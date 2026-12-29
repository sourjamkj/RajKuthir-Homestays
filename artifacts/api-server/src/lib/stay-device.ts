import type { Request, Response } from "express";

import { STAY_COOKIE, cookieMaxAge, newSecret, secretFrom } from "./stay-lock-rules";

/** This phone's own secret, made when it is let in. The page can't read it. */
export function stayDevice(req: Request, res: Response, checkOut: string): string {
  const device = secretFrom(req.cookies?.[STAY_COOKIE]) ?? newSecret();
  res.cookie(STAY_COOKIE, device, { httpOnly: true, sameSite: "lax", secure: process.env["NODE_ENV"] === "production", path: "/api", maxAge: cookieMaxAge(checkOut, new Date()) });
  return device;
}
