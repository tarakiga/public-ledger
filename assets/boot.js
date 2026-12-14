/*
 * Classic (non-module) script, so it also runs when the page is opened
 * straight from disk, where browsers refuse to load modules and data files.
 * It handles the theme button and tells the reader how to serve the site.
 */
(function () {
  'use strict';
  var btn = document.getElementById('themeBtn'), order = ['auto', 'light', 'dark'], i = 0;
  if (btn) btn.addEventListener('click', function () {
    i = (i + 1) % 3;
    var m = order[i];
    if (m === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', m);
    btn.textContent = 'Theme: ' + m;
  });

  var box = document.getElementById('bootState');
  function show(title, html) { if (box) { box.setAttribute('role', 'alert'); box.innerHTML = '<h1>' + title + '</h1>' + html; } }
  var serve = '<p>From the folder that contains this page, run:</p><pre>node tools/serve.mjs</pre><p>then open the address it prints (by default <code>http://localhost:4173/</code>).</p>';
  if (location.protocol === 'file:') {
    show('Serve this site over HTTP', '<p>This page was opened as a file. Browsers do not let a page opened that way load its data files, so nothing can be shown.</p>' + serve);
    window.__bootBlocked = true;
    return;
  }
  /* If the module never starts (very old browser, blocked script), say so instead of loading for ever. */
  window.setTimeout(function () {
    if (!window.__appStarted) show('The site could not start', '<p>The application script did not load. Check that the site is served over HTTP with its <code>assets</code> folder, and that your browser supports JavaScript modules.</p>' + serve);
  }, 8000);
})();
