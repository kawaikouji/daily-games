import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const SERVICE_ACCOUNT_JSON = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
const ROOT_FOLDER_ID = process.env.DRIVE_ROOT_FOLDER_ID || '1FoB9FbHBS3EwDqnUnOhxyAxlGvLK2wLK';

if (!GEMINI_API_KEY) throw new Error('Missing GEMINI_API_KEY secret');
if (!SERVICE_ACCOUNT_JSON) throw new Error('Missing GOOGLE_SERVICE_ACCOUNT_JSON secret');

function getTodayJST() {
  if (process.env.TARGET_DATE && /^\d{8}$/.test(process.env.TARGET_DATE)) {
    return process.env.TARGET_DATE;
  }
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10).replace(/-/g, '');
}

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getGoogleAccessToken(sa) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 3600;
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/drive.readonly',
      aud: 'https://oauth2.googleapis.com/token',
      exp,
      iat,
    })
  );
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(`${header}.${claim}`);
  const signature = sign
    .sign(sa.private_key, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claim}.${signature}`,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Auth failed: ${JSON.stringify(data)}`);
  return data.access_token;
}

async function driveQuery(token, q) {
  const url = new URL('https://www.googleapis.com/drive/v3/files');
  url.searchParams.set('q', q);
  url.searchParams.set('fields', 'files(id,name,mimeType,createdTime)');
  url.searchParams.set('orderBy', 'createdTime desc');
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Drive query failed: ${JSON.stringify(data)}`);
  return data.files || [];
}

async function exportGoogleDocText(token, fileId) {
  const url = `https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=text/plain`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Doc export failed: ${res.status} ${await res.text()}`);
  return await res.text();
}

async function generateHtmlWithGemini(specText, folderName, dateStr) {
  const models = ['gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite'];
  const prompt = `You are an expert HTML5 Canvas casual game developer.
Based on the following Japanese game specification document (${folderName}), build a complete, polished, super fun standalone single-file HTML5/Canvas game.

Requirements:
- Output ONLY raw HTML starting with <!DOCTYPE html> and ending with </html> (no markdown fences, no explanations).
- Must be a standalone single-file HTML containing all CSS and JavaScript (no external images, fonts, or libraries).
- Designed for 9:16 mobile portrait (360x640 logical canvas, cleanly scaled & centered with touch-action: none).
- Implement all core mechanics, visual theme, 3 game improvements, FEVER mode, boosters, procedural Web Audio API sound effects, and localStorage high score saving described in the spec.
- Ensure 60FPS smooth gameplay, responsive one-handed touch/pointer controls, clear Japanese/English UI labels, Start screen, and Retry flow.

--- SPECIFICATION DOCUMENT ---
${specText}`;

  let lastError = null;
  for (const model of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`;
    for (let attempt = 1; attempt <= 2; attempt++) {
      console.log(`Trying ${model} (attempt ${attempt}/2)...`);
      try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.4, maxOutputTokens: 16384 },
        }),
      });
        if (!res.ok) {
          const errText = await res.text();
          lastError = new Error(`Gemini API failed (${model} ${res.status}): ${errText}`);
          console.warn(lastError.message);
          if (res.status === 503 || res.status === 429) {
            await new Promise((r) => setTimeout(r, 5000 * attempt));
            continue;
          }
          break;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let html = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const jsonStr = trimmed.slice(5).trim();
            if (!jsonStr || jsonStr === '[DONE]') continue;
            try {
              const chunk = JSON.parse(jsonStr);
              const parts = chunk.candidates?.[0]?.content?.parts || [];
              for (const part of parts) {
                if (part.text) html += part.text;
              }
            } catch (_) {}
          }
        }

        html = html.replace(/^```html\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '').trim();
        if (html.includes('<html') && html.includes('</html>')) {
          console.log(`Successfully generated HTML with ${model} (${html.length} chars)`);
          return html;
        }
        lastError = new Error(`Invalid HTML output from ${model} (length: ${html.length})`);
        console.warn(lastError.message);
        break;
      } catch (err) {
        lastError = err;
        console.warn(`Fetch error on ${model} attempt ${attempt}: ${err.message}`);
        await new Promise((r) => setTimeout(r, 5000 * attempt));
      }
    }
  }
  throw lastError || new Error('All Gemini models failed');
}

function updatePortalIndex() {
  const gamesDir = path.join(process.cwd(), 'games');
  if (!fs.existsSync(gamesDir)) return;
  const entries = fs
    .readdirSync(gamesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{8}$/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => b.localeCompare(a));

  const cards = entries
    .map((date) => {
      const htmlPath = path.join(gamesDir, date, 'index.html');
      let title = `Daily Game ${date}`;
      if (fs.existsSync(htmlPath)) {
        const match = fs.readFileSync(htmlPath, 'utf8').match(/<title>(.*?)<\/title>/i);
        if (match && match[1]) title = match[1].trim();
      }
      const formatted = `${date.slice(0, 4)}/${date.slice(4, 6)}/${date.slice(6, 8)}`;
      return `<a class="card" href="./games/${date}/"><span class="date">${formatted}</span><span class="title">${title}</span></a>`;
    })
    .join('\n      ');

  const portalHtml = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Daily Games Arcade</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #fef9ef; color: #2b2d42; margin: 0; padding: 24px 16px; }
    .wrap { max-width: 680px; margin: 0 auto; }
    h1 { text-align: center; font-size: 1.6rem; margin-bottom: 20px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
    .card { display: flex; flex-direction: column; gap: 6px; padding: 16px; background: #fff; border-radius: 14px; text-decoration: none; color: inherit; box-shadow: 0 4px 12px rgba(0,0,0,0.08); border: 2px solid #ffd166; }
    .date { font-size: 0.8rem; font-weight: 700; color: #ef476f; }
    .title { font-size: 1.05rem; font-weight: 700; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Daily Games Arcade</h1>
    <div class="grid">
      ${cards}
    </div>
  </div>
</body>
</html>`;

  fs.writeFileSync(path.join(process.cwd(), 'index.html'), portalHtml, 'utf8');
}

async function main() {
  const targetDate = getTodayJST();
  const outDir = path.join(process.cwd(), 'games', targetDate);
  const outFile = path.join(outDir, 'index.html');

  if (fs.existsSync(outFile)) {
    console.log(`Game for ${targetDate} already exists. Skipping.`);
    updatePortalIndex();
    return;
  }

  const sa = JSON.parse(SERVICE_ACCOUNT_JSON);
  const token = await getGoogleAccessToken(sa);

  const folders = await driveQuery(
    token,
    `'${ROOT_FOLDER_ID}' in parents and mimeType = 'application/vnd.google-apps.folder' and name contains '${targetDate}_' and trashed = false`
  );
  if (!folders.length) {
    console.log(`No folder found for ${targetDate} yet. Skipping.`);
    return;
  }

  const targetFolder = folders[0];
  console.log(`Found folder: ${targetFolder.name} (${targetFolder.id})`);

  const docs = await driveQuery(
    token,
    `'${targetFolder.id}' in parents and mimeType = 'application/vnd.google-apps.document' and trashed = false`
  );
  if (!docs.length) {
    console.log(`No specification Google Doc found inside ${targetFolder.name}. Skipping.`);
    return;
  }

  const specText = await exportGoogleDocText(token, docs[0].id);
  console.log(`Exported spec doc (${specText.length} chars). Generating HTML5 game...`);

  const gameHtml = await generateHtmlWithGemini(specText, targetFolder.name, targetDate);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outFile, gameHtml, 'utf8');
  console.log(`Saved ${outFile}`);

  updatePortalIndex();
  console.log('Updated root index.html portal');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

