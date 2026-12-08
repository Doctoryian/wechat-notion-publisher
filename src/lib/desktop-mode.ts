// Shared by the edge middleware and the Node.js routes.
export function isDesktopCredentialsOnly(): boolean {
  return process.env.APP_DESKTOP_CREDENTIALS_ONLY === "1";
}

export function isDesktopProduct(): boolean {
  return process.env.APP_DESKTOP_PRODUCT === "1" && !isDesktopCredentialsOnly();
}
