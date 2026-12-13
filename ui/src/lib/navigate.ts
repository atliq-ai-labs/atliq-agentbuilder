/** Leaves the console for another page of the origin (the platform sign-in). A seam for tests: jsdom cannot navigate. */
export function redirect(url: string): void {
  window.location.replace(url);
}
