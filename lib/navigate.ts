/** Leave the page for `url` with a full load, so a changed cookie is sent. */
export function navigate(url: string): void {
  window.location.href = url
}
