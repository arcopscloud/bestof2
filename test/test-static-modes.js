const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { detectFramework, reclassifyAfterBuild } = require('../src/detector');

const SCRATCH = path.join(__dirname, 'scratch-static-modes');

function setup(name, pkg, files = {}) {
  const dir = path.join(SCRATCH, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

try {
  fs.rmSync(SCRATCH, { recursive: true, force: true });

  // 1. Next.js static export via next.config.ts
  const nextStatic = setup('next-static-cfg', { name: 'n1', dependencies: { next: '16.0.0' } }, {
    'next.config.ts': 'export default { output: "export", images: { unoptimized: true } };'
  });
  const r1 = detectFramework(nextStatic);
  assert.strictEqual(r1.category, 'frontend-only');
  assert.strictEqual(r1.type, 'static-nextjs');
  assert.strictEqual(r1.staticDir, path.join(nextStatic, 'out'));
  assert.strictEqual(r1.staticPrefix, '');

  // 2. Next.js SSR (commented-out output: 'export' must NOT trigger static)
  const nextSsr = setup('next-ssr-commented', { name: 'n2', dependencies: { next: '16.0.0' } }, {
    'next.config.mjs': '// output: "export"\nexport default { reactStrictMode: true };'
  });
  const r2 = detectFramework(nextSsr);
  assert.strictEqual(r2.category, 'fullstack-separable');
  assert.strictEqual(r2.type, 'nextjs');

  // 3. Next.js post-build reclassification (no config flag, but out/ emitted without .next/standalone)
  fs.mkdirSync(path.join(nextSsr, 'out'), { recursive: true });
  fs.writeFileSync(path.join(nextSsr, 'out/index.html'), '<h1>Static</h1>');
  const r3 = reclassifyAfterBuild(r2, nextSsr);
  assert.strictEqual(r3.category, 'frontend-only');
  assert.strictEqual(r3.type, 'static-nextjs');
  assert.strictEqual(r3.staticDir, path.join(nextSsr, 'out'));

  // 4. Nuxt static (ssr: false) vs Nuxt SSR
  const nuxtStatic = setup('nuxt-static', { name: 'nx1', dependencies: { nuxt: '^3.0.0' } }, {
    'nuxt.config.ts': 'export default defineNuxtConfig({ ssr: false });'
  });
  assert.strictEqual(detectFramework(nuxtStatic).category, 'frontend-only');

  const nuxtSsr = setup('nuxt-ssr', { name: 'nx2', dependencies: { nuxt: '^3.0.0' } }, {
    'nuxt.config.ts': 'export default defineNuxtConfig({ ssr: true });'
  });
  assert.strictEqual(detectFramework(nuxtSsr).category, 'fullstack-separable');

  // 5. SvelteKit adapter-static vs Node adapter
  const skStatic = setup('sk-static', { name: 'sk1', devDependencies: { '@sveltejs/kit': '^2.0.0', '@sveltejs/adapter-static': '^3.0.0' } });
  assert.strictEqual(detectFramework(skStatic).category, 'frontend-only');

  const skSsr = setup('sk-ssr', { name: 'sk2', devDependencies: { '@sveltejs/kit': '^2.0.0', '@sveltejs/adapter-node': '^5.0.0' } });
  assert.strictEqual(detectFramework(skSsr).category, 'fullstack-separable');

  // 6. React Router v7 SPA (ssr: false) vs SSR
  const rrSpa = setup('rr-spa', { name: 'rr1', dependencies: { '@react-router/node': '^7.0.0' } }, {
    'react-router.config.ts': 'export default { ssr: false };'
  });
  assert.strictEqual(detectFramework(rrSpa).category, 'frontend-only');

  const rrSsr = setup('rr-ssr', { name: 'rr2', dependencies: { '@react-router/node': '^7.0.0' } }, {
    'react-router.config.ts': 'export default { ssr: true };'
  });
  assert.strictEqual(detectFramework(rrSsr).category, 'fullstack-separable');

  // 7. Astro explicit output: 'static' even with @astrojs/node installed
  const astroStatic = setup('astro-static', { name: 'a1', dependencies: { astro: '^5.0.0', '@astrojs/node': '^9.0.0' } }, {
    'astro.config.mjs': "export default { output: 'static' };"
  });
  assert.strictEqual(detectFramework(astroStatic).category, 'frontend-only');

  // 8. Real web-mt repo check (Next.js static export)
  const webMtDir = path.resolve(__dirname, '../../web-mt');
  if (fs.existsSync(webMtDir)) {
    const webMtInfo = detectFramework(webMtDir);
    assert.strictEqual(webMtInfo.category, 'frontend-only', 'web-mt must be detected as frontend-only');
    assert.strictEqual(webMtInfo.type, 'static-nextjs');
    assert.strictEqual(webMtInfo.staticDir, path.join(webMtDir, 'out'));
  }

  console.log('✅ All static-mode detection & post-build reclassification tests PASSED!');
} finally {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
}

