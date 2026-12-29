const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CF_API = 'https://api.cloudflare.com/client/v4';

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
};

function sanitizeScriptName(name) {
  return String(name || 'bestof2-app')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 63) || 'bestof2-app';
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

function collectStaticAssets(rootDir) {
  const filesByHash = new Map();
  const manifest = {};

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      // Exclude Cloudflare Pages _worker.js / _headers / _redirects from static assets
      if (entry.name === '_worker.js' || entry.name === '_routes.json') {
        continue;
      }
      const relPath = '/' + path.relative(rootDir, fullPath).replace(/\\/g, '/');
      const buf = fs.readFileSync(fullPath);
      const ext = path.extname(fullPath).slice(1).toLowerCase();
      const base64 = buf.toString('base64');
      const hash = crypto
        .createHash('sha256')
        .update(base64 + ext)
        .digest('hex')
        .slice(0, 32);

      manifest[relPath] = { hash, size: buf.length };
      filesByHash.set(hash, {
        hash,
        relPath,
        base64,
        contentType: getContentType(fullPath),
      });
    }
  }

  walk(rootDir);
  return { manifest, filesByHash };
}

async function cfRequest(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Cloudflare API non-JSON response (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok || json.success === false) {
    const msg = json.errors?.map(e => `${e.code}: ${e.message}`).join('; ') || text.slice(0, 200);
    throw new Error(`Cloudflare API error (${res.status}): ${msg}`);
  }
  return json.result;
}

/**
 * Deploys static assets (+ optional _worker.js router) directly via Cloudflare Workers Static Assets REST API.
 * Zero Wrangler CLI dependency. Keeps run_worker_first: false so static frontend traffic is free & unlimited.
 */
async function deployToCloudflareWorkers({
  projectName,
  cdnDir,
  workerCode = '',
  accountId = process.env.CLOUDFLARE_ACCOUNT_ID,
  apiToken = process.env.CLOUDFLARE_API_TOKEN,
  spaFallback = true,
  customDomain = '',
}) {
  if (!accountId || !apiToken) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required for direct Workers API deploy.');
  }

  const scriptName = sanitizeScriptName(projectName);
  const authHeaders = { Authorization: `Bearer ${apiToken}` };
  const { manifest, filesByHash } = collectStaticAssets(cdnDir);
  const totalFiles = Object.keys(manifest).length;

  console.log(`⚡ Deploying ${totalFiles} static assets to Cloudflare Workers API (${scriptName})...`);

  // 1. Create Assets Upload Session
  const session = await cfRequest(
    `${CF_API}/accounts/${accountId}/workers/scripts/${scriptName}/assets-upload-session`,
    {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest }),
    }
  );

  let completionJwt = session.jwt;
  const buckets = Array.isArray(session.buckets) ? session.buckets : [];

  // 2. Upload only missing asset buckets (base64 multipart)
  let uploadedCount = 0;
  for (const bucket of buckets) {
    const form = new FormData();
    for (const hash of bucket) {
      const file = filesByHash.get(hash);
      if (!file) continue;
      form.append(hash, new Blob([file.base64], { type: file.contentType }), hash);
      uploadedCount++;
    }
    const uploadRes = await cfRequest(
      `${CF_API}/accounts/${accountId}/workers/assets/upload?base64=true`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${session.jwt}` },
        body: form,
      }
    );
    if (uploadRes && uploadRes.jwt) {
      completionJwt = uploadRes.jwt;
    }
  }
  console.log(`✔ Assets synced (${uploadedCount} uploaded, ${totalFiles - uploadedCount} cached).`);

  // 3. Deploy Worker script + static assets metadata (run_worker_first: false = $0 unlimited static traffic)
  const hasWorker = Boolean(workerCode && workerCode.trim());
  const metadata = {
    compatibility_date: '2026-01-01',
    assets: {
      jwt: completionJwt,
      config: {
        html_handling: 'auto-trailing-slash',
        // Pure static SPA -> serve index.html on 404.
        // Full-stack (with workerCode) -> 'none' so ALL non-static routes (/api/*, /auth/*, /webhooks/*, SSR)
        // fall through to the Worker while real static files STILL serve directly at $0 unlimited!
        not_found_handling: hasWorker ? 'none' : (spaFallback ? 'single-page-application' : 'none'),
        run_worker_first: false,
      },
    },
  };

  const scriptForm = new FormData();
  if (hasWorker) {
    metadata.main_module = 'worker.js';
    metadata.bindings = [{ type: 'assets', name: 'ASSETS' }];
    scriptForm.append(
      'worker.js',
      new Blob([workerCode], { type: 'application/javascript+module' }),
      'worker.js'
    );
  }
  scriptForm.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json' })
  );

  await cfRequest(`${CF_API}/accounts/${accountId}/workers/scripts/${scriptName}`, {
    method: 'PUT',
    headers: authHeaders,
    body: scriptForm,
  });

  // 4. Enable workers.dev route & resolve subdomain
  let workersSubdomain = '';
  try {
    const sub = await cfRequest(`${CF_API}/accounts/${accountId}/workers/subdomain`, {
      headers: authHeaders,
    });
    workersSubdomain = sub?.subdomain || '';
  } catch {
    // Subdomain lookup is best-effort
  }

  try {
    await cfRequest(`${CF_API}/accounts/${accountId}/workers/scripts/${scriptName}/subdomain`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
  } catch {
    // May already be enabled
  }

  let url = workersSubdomain
    ? `https://${scriptName}.${workersSubdomain}.workers.dev`
    : `https://${scriptName}.workers.dev`;

  // 5. Optional custom domain attachment
  if (customDomain) {
    try {
      const rootZone = customDomain.split('.').slice(-2).join('.');
      const zones = await cfRequest(`${CF_API}/zones?name=${encodeURIComponent(rootZone)}`, {
        headers: authHeaders,
      });
      const zoneId = zones?.[0]?.id;
      if (zoneId) {
        await cfRequest(`${CF_API}/accounts/${accountId}/workers/domains`, {
          method: 'PUT',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            environment: 'production',
            hostname: customDomain,
            service: scriptName,
            zone_id: zoneId,
          }),
        });
        url = `https://${customDomain}`;
      }
    } catch (domErr) {
      console.warn(`⚠ Custom domain '${customDomain}' could not be attached: ${domErr.message}`);
    }
  }

  return { url, scriptName, mode: 'workers-static-assets' };
}

module.exports = { deployToCloudflareWorkers, sanitizeScriptName };

