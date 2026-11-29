/** The 2D context members a worker's canvas shares with a window's: all but `canvas`. */
type SharedCanvasContext = Omit<OffscreenCanvasRenderingContext2D, "canvas">;

/**
 * The office painters declare a window's 2D context, which adds focus and attribute members a
 * worker's context lacks, but draw only through the members the two share.
 */
export function painterContext(context: SharedCanvasContext): CanvasRenderingContext2D {
  // SAFETY: the painters never read the members only a window's context has.
  return context as CanvasRenderingContext2D;
}
