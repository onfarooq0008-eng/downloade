'use strict';

/**
 * Vercel build step for TokGrab.
 *
 * Vercel serves files from the output directory before applying rewrites. If
 * the HTML files stayed there, `/` would be served as a static page and the
 * server-side SEO/AdSense injection would never run. This script copies only
 * the static assets (CSS, JS, images, manifest) and leaves every `.html` file
 * for the function, which reads it from the bundled `public/` directory.
 */

const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const source = path.join(root, 'public');
const output = path.join(root, 'vercel-static');

fs.rmSync(output, { recursive: true, force: true });
fs.mkdirSync(output, { recursive: true });

let copied = 0;
for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) continue;
  fs.cpSync(path.join(source, entry.name), path.join(output, entry.name), {
    recursive: true,
  });
  copied += 1;
}

console.log(
  `[vercel-build] copied ${copied} static assets to vercel-static/ ` +
    '(HTML is served by api/index.js)'
);
