import express, { type ErrorRequestHandler, type Express } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import router from "./routes";
import waWebhookRouter from "./routes/wa-webhook";
import igWebhookRouter from "./routes/ig-webhook";
import waHermesSyncRouter from "./routes/wa-hermes-sync";
import mcpRouter from "./routes/mcp";
import { logger } from "./lib/logger";
import { prerenderFileFor, staticCacheControl, withPrerender, wwwRedirectTarget } from "./lib/site-host";
import { injectMeta, isKnownPath, isPrivatePath, llmsTxt, sitemapXml } from "./lib/seo";
import { withRateFacts } from "./lib/rate-facts";
import { getRatePlan, rateForNight, type RatePlan } from "./lib/rates-repo";
import { todayInIndia } from "./lib/guest-lookup";

const app: Express = express();


// Railway (and most PaaS hosts) terminate TLS at a proxy. Without this,
// req.ip is the proxy's address and req.secure is always false.
app.set("trust proxy", 1);

// Express announces itself in an X-Powered-By header on every response. It
// tells an attacker which stack to try exploits against and tells a guest
// nothing at all.
app.disable("x-powered-by");

// One address for the site: www answers with a permanent redirect to the
// bare domain (see lib/site-host.ts).
app.use((req, res, next) => {
  const target = wwwRedirectTarget(req.headers.host, req.originalUrl);
  if (target) {
    res.redirect(301, target);
    return;
  }
  next();
});

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

/**
 * The browser app is served from this same origin, so nothing legitimate needs
 * a cross-origin credentialed request. `origin: true` reflected back whatever
 * Origin the caller sent and paired it with credentials, which is as permissive
 * as CORS gets. Locked to the site's own origins; anything else receives no
 * CORS headers and is refused by the browser.
 */
const ALLOWED_ORIGINS = [
  "https://rajkuthirhomestays.casa",
  "https://www.rajkuthirhomestays.casa",
  ...(process.env.NODE_ENV === "production"
    ? []
    : ["http://localhost:5173", "http://localhost:3000"]),
];

app.use(
  cors({
    credentials: true,
    origin(origin, callback) {
      // Same-origin and server-to-server requests carry no Origin header.
      if (!origin || ALLOWED_ORIGINS.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
  }),
);

/**
 * Baseline security headers.
 *
 * No Content-Security-Policy yet: the app relies on inline styles and would
 * need a nonce pipeline first, and a half-right CSP breaks the site silently —
 * worse than not having one. These four are safe, cost nothing, and close the
 * clickjacking and MIME-sniffing gaps around the admin console.
 */
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Permissions-Policy",
    // camera=(self): the pre-arrival page lets guests photograph their ID in the page.
    "geolocation=(), microphone=(), camera=(self), payment=()",
  );
  next();
});

app.use(cookieParser());
// A whole group's ID photos arrive in one request: about 30 guests, front and back (id-photo-check.ts MAX_TOTAL_BYTES).
app.use("/api/guest/onboarding/submit", express.json({ limit: "40mb" }));
app.use(
  express.json({
    limit: "12mb",
    // Stash the raw body for the WhatsApp webhook's HMAC signature check.
    // The verify callback fires before parsing; we save the raw bytes on req
    // so the webhook route can compute the HMAC without re-serialising.
    verify(req, _res, buf) {
      if (req.url === "/webhooks/whatsapp" || req.url?.startsWith("/webhooks/whatsapp?")) {
        (req as unknown as { rawBody: Buffer }).rawBody = buf;
      }
      if (req.url === "/webhooks/instagram" || req.url?.startsWith("/webhooks/instagram?")) {
        (req as unknown as { rawBody: Buffer }).rawBody = buf;
      }
      // Cashfree's payment webhook: base64 HMAC over timestamp + raw body.
      if (req.url === "/api/book/cashfree/webhook" || req.url?.startsWith("/api/book/cashfree/webhook?")) {
        (req as unknown as { rawBody: Buffer }).rawBody = buf;
      }
      // Razorpay's payment webhook: hex HMAC over the raw body.
      if (req.url === "/api/razorpay/webhook" || req.url?.startsWith("/api/razorpay/webhook?")) {
        (req as unknown as { rawBody: Buffer }).rawBody = buf;
      }
    },
  }),
);
app.use(express.urlencoded({ extended: true }));

// WhatsApp Cloud API webhook — outside /api because Meta's verification
// handshake is a plain GET that must return hub.challenge directly.
app.use(waWebhookRouter);
// Instagram DM webhook (dark ingest: stores only).
app.use(igWebhookRouter);
// Authenticated internal callback from Hermes after Meta accepts an outbound message.
app.use(waHermesSyncRouter);

// The Claude connector (MCP + its OAuth sign-in): /mcp, /authorize, /token,
// /register, /revoke, /oauth/consent and /.well-known/*. See routes/mcp.ts.
app.use(mcpRouter);

app.use("/api", router);

const here = path.dirname(fileURLToPath(import.meta.url));

const clientDistCandidates = [
  process.env.CLIENT_DIST,
  path.resolve(process.cwd(), "../raj-kuthir/dist/public"),
  path.resolve(process.cwd(), "artifacts/raj-kuthir/dist/public"),
  path.resolve(here, "../../raj-kuthir/dist/public"),
  path.resolve(here, "../../../raj-kuthir/dist/public"),
].filter(Boolean) as string[];

const clientDist = clientDistCandidates.find((p) => existsSync(p));

if (clientDist) {
  logger.info({ clientDist }, "Serving frontend from disk");
  // `index: false` is load-bearing, not tidiness. With the default,
  // express.static answers a bare "/" with the built index.html straight off
  // disk — the request never reaches the middleware below, so the homepage,
  // and only the homepage, went out with the build's placeholder <title>, no
  // JSON-LD and no analytics tag while every other route was injected
  // correctly. Turning the directory index off makes "/" fall through like
  // everything else. seo.test.ts asserts this option is still set.
  app.use(
    express.static(clientDist, {
      index: false,
      // Vite names everything under /assets/ by its content hash, so a changed
      // file is a new URL: those can be cached for a year. Other files in the
      // public folder (photos, icons) keep their names when edited, so a day.
      setHeaders(res, filePath) {
        res.setHeader("Cache-Control", staticCacheControl(path.relative(clientDist, filePath)));
      },
    }),
  );

  /**
   * The built index.html, read once. Railway restarts the process on every
   * deploy, so there is no staleness to manage.
   */
  const indexHtmlPath = path.join(clientDist, "index.html");
  let baseHtml: string | null = null;

  const readBaseHtml = (): string => {
    if (baseHtml === null) baseHtml = readFileSync(indexHtmlPath, "utf8");
    return baseHtml;
  };

  /**
   * Public pages prerendered at build time (raj-kuthir/scripts/prerender.mjs),
   * read once per route. Null when a page has none — it then goes out as the
   * plain shell and renders in the browser, as every page used to.
   */
  const prerenderDir = path.join(clientDist, "..", "prerender");
  const prerendered = new Map<string, string | null>();
  const prerenderFor = (route: string): string | null => {
    if (!prerendered.has(route)) {
      const file = path.join(prerenderDir, prerenderFileFor(route));
      prerendered.set(route, existsSync(file) ? readFileSync(file, "utf8") : null);
    }
    return prerendered.get(route) ?? null;
  };

  // The rate plan for the HTML, refreshed in the background at most every
  // five minutes so no page request ever waits on the database.
  let htmlPlan: RatePlan | null = null;
  let htmlPlanAt = 0;
  const ratePlanForHtml = (): RatePlan | null => {
    if (Date.now() - htmlPlanAt > 5 * 60_000) {
      htmlPlanAt = Date.now();
      getRatePlan().then((plan) => { htmlPlan = plan; }, (error) => logger.warn({ error }, "Could not read rates for the page HTML"));
    }
    return htmlPlan;
  };
  ratePlanForHtml();

  app.get("/sitemap.xml", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.type("application/xml").send(sitemapXml());
  });

  app.get("/llms.txt", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.type("text/plain; charset=utf-8").send(llmsTxt());
  });

  app.use((req, res, next) => {
    // HEAD is included: crawlers and link previewers use it, and Express
    // strips the body for us.
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (req.path === "/api" || req.path.startsWith("/api/")) return next();

    // A path with a file extension that express.static did not find is a
    // missing asset, not a client route. Answering it with the HTML shell
    // gives the browser a MIME-type error for scripts and a soft 404 for
    // everything else, so let it fall through to a real 404.
    if (path.extname(req.path)) return next();

    // Private routes also get the header, in case a crawler skips the HTML.
    if (isPrivatePath(req.path)) {
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
    }

    // Unknown routes still render — the SPA shows its not-found page — but a
    // 200 here is a soft 404: it lets Google index junk URLs and burns crawl
    // budget on a small site that has very little of it to spare.
    if (!isKnownPath(req.path)) {
      res.status(404);
    }

    try {
      // The page itself is always revalidated, so a deploy shows at once.
      res.setHeader("Cache-Control", "no-cache");
      const fragment = res.statusCode === 200 && !isPrivatePath(req.path) ? prerenderFor(req.path) : null;
      // Live rates and festival dates as plain text, for readers that run no script.
      res.type("html").send(withRateFacts(withPrerender(injectMeta(readBaseHtml(), req.path), fragment), req.path, ratePlanForHtml(), todayInIndia(), rateForNight));
    } catch (error) {
      // A metadata problem must never take the site down. The raw shell is
      // safe to send for any route: it carries no canonical, og:url or
      // description, so a failure here cannot hand an inner page the
      // homepage's identity. seo.test.ts holds index.html to that.
      logger.warn({ error, path: req.path }, "Falling back to raw index.html");
      res.sendFile(indexHtmlPath);
    }
  });
} else {
  logger.warn(
    { tried: clientDistCandidates },
    "Frontend build not found — API will run without serving the site",
  );
}

/**
 * Terminal error handler.
 *
 * Express's built-in handler puts `err.stack` in the RESPONSE BODY whenever
 * NODE_ENV is not exactly "production" — and nothing here guarantees Railway
 * sets it. One unhandled throw in a route would have shown a visitor the
 * server's file paths and internal function names. This logs the detail where
 * it belongs and hands the caller a sentence.
 *
 * Four parameters, and registered last: Express identifies error handlers by
 * arity, and only ones mounted after every route can catch anything.
 */
const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  logger.error({ error, path: req.path }, "Unhandled error");

  if (res.headersSent) return;

  // Owner-console routes say what actually failed: only the signed-in owner
  // reaches code under /api/admin (requireAdmin answers everyone else first),
  // and "Something went wrong" leaves them nothing to report.
  const detail =
    req.originalUrl.startsWith("/api/admin") && error instanceof Error ? ` (${error.message.slice(0, 200)})` : "";

  res
    .status(500)
    .json({ error: `Something went wrong. Please try again in a moment.${detail}` });
};

app.use(errorHandler);

export default app;
