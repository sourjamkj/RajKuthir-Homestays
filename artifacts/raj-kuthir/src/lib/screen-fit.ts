/**
 * How much to enlarge a phone-sized page when a phone browser lays it out as a desktop
 * ("Desktop site" on, or an in-app browser that ignores the viewport tag): the page then sees a
 * ~980px-wide window on a ~400px-wide phone, and everything is drawn tiny in the middle
 * (owner's screenshot, 22 Dec 2026). The phone's own width is still screen.width, so scaling
 * by the ratio fills the screen exactly as on a normal phone. 1 everywhere else.
 */
export function screenZoom(innerWidth: number, screenWidth: number): number {
  if (!(screenWidth > 0) || screenWidth >= 600) return 1; // tablets and desktops: leave as laid out
  if (innerWidth <= screenWidth * 1.25) return 1; // a normal phone layout
  return innerWidth / screenWidth;
}
