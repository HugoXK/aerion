// The first paint.
//
// This classic script runs in <head>, before the document is parsed and long
// before the deferred modules, so the edition and the theme are on <html>
// before anything is drawn. Without it the page paints once in the default
// edition and then repaints when theme.mjs arrives. theme.mjs keeps the same
// keys and the same defaults, so the two can never disagree.
(function () {
  var root = document.documentElement;
  var dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  // The defaults first: a browser that refuses storage still gets the journal
  // edition in the traveller's system colour.
  root.dataset.edition = 'journal';
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.themePreference = 'system';
  try {
    var edition = localStorage.getItem('aerion.edition');
    if (edition !== 'journal' && edition !== 'flight' && edition !== 'museum') edition = 'journal';
    root.dataset.edition = edition;
    var stored = localStorage.getItem(edition === 'journal' ? 'aerion.theme' : 'aerion.theme.' + edition);
    var preference = stored === 'light' || stored === 'dark' || stored === 'system' ? stored : (edition === 'museum' ? 'dark' : 'light');
    var resolved = preference === 'system' ? (dark ? 'dark' : 'light') : preference;
    root.dataset.theme = resolved;
    root.dataset.themePreference = preference;
    root.style.colorScheme = resolved;
  } catch (error) {
    // Storage refused: the attributes above stand, and theme.mjs applies the
    // same defaults when it loads.
  }
})();
