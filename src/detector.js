const fs = require('fs');
const path = require('path');

function readConfigText(projectDir, baseNames) {
  const exts = ['.js', '.mjs', '.cjs', '.ts', '.mts'];
  for (const base of baseNames) {
    for (const ext of exts) {
      const p = path.join(projectDir, `${base}${ext}`);
      if (fs.existsSync(p)) {
        try {
          const raw = fs.readFileSync(p, 'utf8');
          // Strip block and line comments so commented-out flags don't trigger false positives
          return raw
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/^\s*\/\/.*$/gm, '');
        } catch (e) {}
      }
    }
  }
  return '';
}

function isNextStaticConfig(projectDir) {
  const cfg = readConfigText(projectDir, ['next.config']);
  return /\boutput\s*:\s*['"]export['"]/.test(cfg);
}

function isNuxtStaticConfig(projectDir) {
  const cfg = readConfigText(projectDir, ['nuxt.config']);
  return /\bssr\s*:\s*false\b/.test(cfg);
}

function isSvelteStaticConfig(projectDir, deps) {
  if (deps['@sveltejs/adapter-static']) return true;
  const cfg = readConfigText(projectDir, ['svelte.config']);
  return /@sveltejs\/adapter-static/.test(cfg);
}

function isRemixStaticConfig(projectDir) {
  const rrCfg = readConfigText(projectDir, ['react-router.config']);
  if (/\bssr\s*:\s*false\b/.test(rrCfg)) return true;
  const viteCfg = readConfigText(projectDir, ['vite.config']);
  return /\bssr\s*:\s*false\b/.test(viteCfg);
}

function isAstroStaticConfig(projectDir) {
  const cfg = readConfigText(projectDir, ['astro.config']);
  return /\boutput\s*:\s*['"]static['"]/.test(cfg);
}

function hasFile(base, rel) {
  return fs.existsSync(path.join(base, rel));
}

/**
 * Post-build reclassification: inspects actual emitted artifacts so dynamic configs
 * or custom scripts (e.g. `next build && next export`, `nuxt generate`) still deploy
 * as pure Cloudflare Pages CDN sites with zero Lambda compute when no server exists.
 */
function reclassifyAfterBuild(frameworkInfo, projectDir) {
  if (!frameworkInfo || frameworkInfo.category !== 'fullstack-separable') {
    return frameworkInfo;
  }

  if (frameworkInfo.type === 'nextjs') {
    if (hasFile(projectDir, 'out') && !hasFile(projectDir, '.next/standalone')) {
      return {
        ...frameworkInfo,
        category: 'frontend-only',
        type: 'static-nextjs',
        name: 'Next.js (Static Export)',
        staticDir: path.join(projectDir, 'out'),
        staticPrefix: '',
        serverDir: undefined
      };
    }
  }

  if (frameworkInfo.type === 'nitro') {
    if (hasFile(projectDir, '.output/public') && !hasFile(projectDir, '.output/server')) {
      return {
        ...frameworkInfo,
        category: 'frontend-only',
        type: 'static-nitro',
        name: `${frameworkInfo.name} (Static)`,
        staticDir: path.join(projectDir, '.output/public'),
        staticPrefix: '',
        serverDir: undefined
      };
    }
  }

  if (frameworkInfo.type === 'sveltekit') {
    const hasServerEntry =
      hasFile(projectDir, 'build/handler.js') ||
      hasFile(projectDir, 'build/index.js') ||
      hasFile(projectDir, '.svelte-kit/output/server/index.js');
    if ((hasFile(projectDir, 'build/client') || hasFile(projectDir, 'build/index.html')) && !hasServerEntry) {
      return {
        ...frameworkInfo,
        category: 'frontend-only',
        type: 'static-sveltekit',
        name: 'SvelteKit (Static)',
        staticDir: hasFile(projectDir, 'build/client')
          ? path.join(projectDir, 'build/client')
          : path.join(projectDir, 'build'),
        staticPrefix: '',
        serverDir: undefined
      };
    }
  }

  if (frameworkInfo.type === 'remix') {
    if (hasFile(projectDir, 'build/client') && !hasFile(projectDir, 'build/server')) {
      return {
        ...frameworkInfo,
        category: 'frontend-only',
        type: 'static-remix',
        name: `${frameworkInfo.name} (SPA)`,
        staticDir: path.join(projectDir, 'build/client'),
        staticPrefix: '',
        serverDir: undefined
      };
    }
  }

  if (frameworkInfo.type === 'astro') {
    if (hasFile(projectDir, 'dist') && !hasFile(projectDir, 'dist/server')) {
      return {
        ...frameworkInfo,
        category: 'frontend-only',
        type: 'static-astro',
        name: 'Astro (Static)',
        staticDir: path.join(projectDir, 'dist'),
        staticPrefix: '',
        serverDir: undefined
      };
    }
  }

  return frameworkInfo;
}

/**
 * Universal Framework & Architecture Detector.
 * Zero hardcoded framework limitations.
 * Detects:
 * - 'fullstack-separable': Next.js, Nuxt, Remix, SvelteKit, Astro, TanStack Start, SolidStart
 * - 'frontend-only': Vite (React/Vue/Svelte/Lit), CRA, Angular, Gatsby, Static HTML
 * - 'backend-only': Express, Fastify, NestJS, Hono, Koa, AdonisJS, Generic Node Servers
 * 
 * @param {string} projectDir 
 * @returns {object} frameworkInfo
 */
function detectFramework(projectDir) {
  const pkgPath = path.join(projectDir, 'package.json');
  let pkg = {};
  if (fs.existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (e) {}
  }

  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const sanitizedName = pkg.name ? pkg.name.replace(/[^a-zA-Z0-9-_]/g, '-') : path.basename(projectDir);

  // -------------------------------------------------------------------------
  // 0. DECOUPLED MONOREPO (frontend/ + backend/ or client/ + server/)
  // -------------------------------------------------------------------------
  const candidateFrontendDirs = ['frontend', 'client', 'web', 'ui'];
  const candidateBackendDirs = ['backend', 'server', 'api'];

  const foundFrontend = candidateFrontendDirs.find(d => fs.existsSync(path.join(projectDir, d)));
  const foundBackend = candidateBackendDirs.find(d => fs.existsSync(path.join(projectDir, d)));

  if (foundFrontend && foundBackend) {
    const fPath = path.join(projectDir, foundFrontend);
    const bPath = path.join(projectDir, foundBackend);
    const staticCandidates = ['dist', 'build', 'out', 'public'];
    let staticDir = path.join(fPath, 'dist');
    for (const c of staticCandidates) {
      if (fs.existsSync(path.join(fPath, c))) {
        staticDir = path.join(fPath, c);
        break;
      }
    }

    return {
      category: 'decoupled-monorepo',
      type: 'monorepo',
      name: `Monorepo (${foundFrontend} + ${foundBackend})`,
      projectName: sanitizedName,
      frontendDir: fPath,
      backendDir: bPath,
      staticDir: staticDir,
      staticPrefix: '',
      publicDir: path.join(fPath, 'public'),
      serverDir: bPath
    };
  }

  // Next.js (Static Export vs Full-Stack SSR)
  if (deps['next'] || fs.existsSync(path.join(projectDir, '.next'))) {
    const isStatic =
      isNextStaticConfig(projectDir) ||
      (hasFile(projectDir, 'out') && !hasFile(projectDir, '.next/standalone'));
    if (isStatic) {
      return {
        category: 'frontend-only',
        type: 'static-nextjs',
        name: 'Next.js (Static Export)',
        projectName: sanitizedName,
        staticDir: path.join(projectDir, 'out'),
        staticPrefix: '',
        publicDir: path.join(projectDir, 'public')
      };
    }
    return {
      category: 'fullstack-separable',
      type: 'nextjs',
      name: 'Next.js',
      projectName: sanitizedName,
      staticDir: path.join(projectDir, '.next/static'),
      staticPrefix: '_next/static',
      publicDir: path.join(projectDir, 'public'),
      serverDir: path.join(projectDir, '.next/standalone')
    };
  }

  // Nuxt / Nitro / TanStack Start / SolidStart (Static/SPA vs Full-Stack SSR)
  if (deps['nuxt'] || deps['nitropack'] || deps['@tanstack/start'] || deps['solid-start'] || fs.existsSync(path.join(projectDir, '.output/nitro.json'))) {
    const name = deps['nuxt'] ? 'Nuxt' : deps['@tanstack/start'] ? 'TanStack Start' : deps['solid-start'] ? 'SolidStart' : 'Nitro';
    const isStatic =
      (deps['nuxt'] && isNuxtStaticConfig(projectDir)) ||
      (hasFile(projectDir, '.output/public') && !hasFile(projectDir, '.output/server'));
    if (isStatic) {
      return {
        category: 'frontend-only',
        type: 'static-nitro',
        name: `${name} (Static)`,
        projectName: sanitizedName,
        staticDir: path.join(projectDir, '.output/public'),
        staticPrefix: '',
        publicDir: path.join(projectDir, 'public')
      };
    }
    return {
      category: 'fullstack-separable',
      type: 'nitro',
      name: name,
      projectName: sanitizedName,
      staticDir: path.join(projectDir, '.output/public'),
      staticPrefix: '',
      publicDir: path.join(projectDir, 'public'),
      serverDir: path.join(projectDir, '.output/server')
    };
  }

  // SvelteKit (adapter-static vs Node adapter)
  if (deps['@sveltejs/kit']) {
    const hasServerEntry =
      hasFile(projectDir, 'build/handler.js') ||
      hasFile(projectDir, 'build/index.js') ||
      hasFile(projectDir, '.svelte-kit/output/server/index.js');
    const isStatic =
      isSvelteStaticConfig(projectDir, deps) ||
      ((hasFile(projectDir, 'build/client') || hasFile(projectDir, 'build/index.html')) && !hasServerEntry);
    if (isStatic) {
      return {
        category: 'frontend-only',
        type: 'static-sveltekit',
        name: 'SvelteKit (Static)',
        projectName: sanitizedName,
        staticDir: hasFile(projectDir, 'build/client')
          ? path.join(projectDir, 'build/client')
          : path.join(projectDir, 'build'),
        staticPrefix: '',
        publicDir: path.join(projectDir, 'static')
      };
    }
    const staticDir = fs.existsSync(path.join(projectDir, 'build/client'))
      ? path.join(projectDir, 'build/client')
      : path.join(projectDir, '.svelte-kit/output/client');
    const serverDir = fs.existsSync(path.join(projectDir, 'build'))
      ? path.join(projectDir, 'build')
      : path.join(projectDir, '.svelte-kit/output/server');

    return {
      category: 'fullstack-separable',
      type: 'sveltekit',
      name: 'SvelteKit',
      projectName: sanitizedName,
      staticDir: staticDir,
      staticPrefix: '',
      publicDir: path.join(projectDir, 'static'),
      serverDir: serverDir
    };
  }

  // Remix / React Router v7 (SPA mode ssr:false vs SSR)
  if (deps['@react-router/node'] || deps['@react-router/serve'] || deps['@remix-run/react'] || deps['@remix-run/node'] || deps['@remix-run/serve']) {
    const isRR7 = deps['@react-router/node'] || deps['@react-router/serve'];
    const baseName = isRR7 ? 'React Router v7' : 'Remix';
    const isStatic =
      isRemixStaticConfig(projectDir) ||
      (hasFile(projectDir, 'build/client') && !hasFile(projectDir, 'build/server'));
    if (isStatic) {
      return {
        category: 'frontend-only',
        type: 'static-remix',
        name: `${baseName} (SPA)`,
        projectName: sanitizedName,
        staticDir: path.join(projectDir, 'build/client'),
        staticPrefix: '',
        publicDir: path.join(projectDir, 'public')
      };
    }
    return {
      category: 'fullstack-separable',
      type: 'remix',
      name: baseName,
      projectName: sanitizedName,
      staticDir: path.join(projectDir, 'build/client'),
      staticPrefix: '',
      publicDir: path.join(projectDir, 'public'),
      serverDir: projectDir
    };
  }

  // Astro (SSR mode — explicit output:'static' stays frontend-only even if adapter is installed)
  if (deps['astro'] && !isAstroStaticConfig(projectDir) && (deps['@astrojs/node'] || fs.existsSync(path.join(projectDir, 'dist/server')))) {
    return {
      category: 'fullstack-separable',
      type: 'astro',
      name: 'Astro (SSR)',
      projectName: sanitizedName,
      staticDir: path.join(projectDir, 'dist/client'),
      staticPrefix: '',
      publicDir: path.join(projectDir, 'public'),
      serverDir: projectDir
    };
  }

  // -------------------------------------------------------------------------
  // 2. BACKEND ONLY OR MONOLITHS (Lambda Web Function)
  // -------------------------------------------------------------------------
  const backendFrameworks = [
    { dep: 'express', name: 'Express' },
    { dep: 'fastify', name: 'Fastify' },
    { dep: '@nestjs/core', name: 'NestJS' },
    { dep: 'koa', name: 'Koa' },
    { dep: '@adonisjs/core', name: 'AdonisJS' },
    { dep: '@hapi/hapi', name: 'Hapi' }
  ];

  for (const bf of backendFrameworks) {
    if (deps[bf.dep]) {
      return {
        category: 'backend-only',
        type: 'backend',
        name: bf.name,
        projectName: sanitizedName,
        serverDir: projectDir
      };
    }
  }

  if (deps['hono'] && !deps['vite']) {
    return {
      category: 'backend-only',
      type: 'backend',
      name: 'Hono',
      projectName: sanitizedName,
      serverDir: projectDir
    };
  }

  // -------------------------------------------------------------------------
  // 3. PURE FRONTEND FRAMEWORKS (Cloudflare Pages CDN)
  // -------------------------------------------------------------------------
  if (deps['vite'] || deps['react-scripts'] || deps['@vue/cli-service'] || deps['astro'] || deps['@angular/core'] || deps['gatsby']) {
    const name = deps['vite'] ? 'Vite' : deps['@angular/core'] ? 'Angular' : deps['gatsby'] ? 'Gatsby' : 'Frontend SPA';
    const staticCandidates = ['dist', 'build', 'out', 'public'];
    let staticDir = path.join(projectDir, 'dist');
    for (const c of staticCandidates) {
      if (fs.existsSync(path.join(projectDir, c))) {
        staticDir = path.join(projectDir, c);
        break;
      }
    }

    return {
      category: 'frontend-only',
      type: 'frontend',
      name: name,
      projectName: sanitizedName,
      staticDir: staticDir,
      staticPrefix: '',
      publicDir: path.join(projectDir, 'public')
    };
  }

  // -------------------------------------------------------------------------
  // 4. FALLBACK INSPECTION (Filesystem Artifacts)
  // -------------------------------------------------------------------------
  if (fs.existsSync(path.join(projectDir, 'index.html')) || fs.existsSync(path.join(projectDir, 'dist'))) {
    return {
      category: 'frontend-only',
      type: 'static',
      name: 'Static Site',
      projectName: sanitizedName,
      staticDir: fs.existsSync(path.join(projectDir, 'dist')) ? path.join(projectDir, 'dist') : projectDir,
      staticPrefix: '',
      publicDir: path.join(projectDir, 'public')
    };
  }

  return {
    category: 'backend-only',
    type: 'generic-server',
    name: 'Node Server',
    projectName: sanitizedName,
    serverDir: projectDir
  };
}

module.exports = { detectFramework, reclassifyAfterBuild };
