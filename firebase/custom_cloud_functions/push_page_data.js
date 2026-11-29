/*
 * The data a push notification carries so that a tap opens a page in the app.
 *
 * The app reads the page from `initialPageName`. These functions used to send it
 * only as `initialPage`, a name the app never looks at, so a tap opened no page.
 * `initialPage` is kept as it was; `initialPageName` is added when a page is chosen.
 * With no page chosen the data is exactly what was sent before.
 */
function pushPageData(initialPageName, initialPageParameters) {
  const page = typeof initialPageName === "string" ? initialPageName.trim() : "";
  const extra =
    initialPageParameters && typeof initialPageParameters === "object" ? initialPageParameters : {};
  const data = { ...extra, initialPage: page || "HomePage" };
  delete data.initialPageName;
  if (page) {
    data.initialPageName = page;
  }
  return data;
}

module.exports = { pushPageData };
