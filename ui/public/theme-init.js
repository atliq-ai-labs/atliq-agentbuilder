// Applies the saved theme before first paint so the page never flashes the wrong colours.
(function () {
  try {
    var stored = localStorage.getItem("atliq-theme");
    if (stored === "light" || stored === "dark") document.documentElement.setAttribute("data-theme", stored);
  } catch {
    /* storage can be unavailable: the system setting decides */
  }
})();
