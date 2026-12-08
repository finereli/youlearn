// HTML pages bundled into the Worker as text (wrangler's default Text rule).
declare module '*.html' {
  const html: string
  export default html
}
