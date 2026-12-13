// Vite inlines the worker into the bundle, which the mobile WebView's single script needs.
declare module "*streamSession.worker.ts?worker&inline" {
  const StreamWorker: new () => Worker;
  export default StreamWorker;
}
