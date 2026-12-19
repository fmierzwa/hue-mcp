/* Runs before the page paints, so the chosen theme shows without a flash. */
(function () {
  var root = document.documentElement;
  var theme = "carmine", pref = "system";
  try {
    theme = localStorage.getItem("hue-mcp.theme") || theme;
    pref = localStorage.getItem("hue-mcp.mode") || pref;
  } catch (e) { /* storage blocked */ }
  if (["carmine", "amber", "slate"].indexOf(theme) < 0) theme = "carmine";
  var light = pref === "light" || (pref === "system" && window.matchMedia("(prefers-color-scheme: light)").matches);
  root.dataset.theme = theme;
  root.dataset.mode = light ? "light" : "dark";
  root.dataset.modePref = pref;
})();
