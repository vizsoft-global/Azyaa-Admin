/*
 * The page a push notification opens when it is tapped.
 * Run: node push_page_data.test.js
 */
const assert = require("assert");
const { pushPageData } = require("./push_page_data.js");

let checks = 0;
function same(actual, expected, label) {
  assert.deepStrictEqual(actual, expected, label);
  checks += 1;
}

// No page chosen: exactly what the functions sent before, so a tap behaves as it always has.
same(pushPageData(undefined, undefined), { initialPage: "HomePage" }, "no page");
same(pushPageData("", {}), { initialPage: "HomePage" }, "empty page");
same(pushPageData("   ", null), { initialPage: "HomePage" }, "blank page");

// A page chosen: the app reads `initialPageName`, so it is sent under that name too.
same(pushPageData("Orders", undefined), { initialPage: "Orders", initialPageName: "Orders" }, "page chosen");
same(pushPageData(" Shop ", {}), { initialPage: "Shop", initialPageName: "Shop" }, "page is trimmed");

// Extra parameters are still merged in, and can never replace the page fields.
same(
  pushPageData("Orders", { ref: "abc", initialPageName: "Evil", initialPage: "Evil" }),
  { ref: "abc", initialPage: "Orders", initialPageName: "Orders" },
  "parameters merged, page fields win",
);
same(pushPageData(undefined, { ref: "abc" }), { ref: "abc", initialPage: "HomePage" }, "parameters without a page");

// Anything that is not text is treated as no page.
same(pushPageData(42, undefined), { initialPage: "HomePage" }, "number is not a page");
same(pushPageData({ a: 1 }, undefined), { initialPage: "HomePage" }, "object is not a page");

console.log("push page data: " + checks + " checks passed");
