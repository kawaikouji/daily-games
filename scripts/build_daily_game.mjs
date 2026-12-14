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

async function downloadDriveFileBase64(token, fileId) {
  const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Image download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.toString('base64');
}

async function planVisualAssets(specText, folderName, imageInfo) {
  const models = ['gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite'];
  const prompt = `Analyze this Japanese mobile game specification (${folderName}) and the attached reference mockup image.
Design 4 essential visual assets to generate with an image generation AI so the HTML5 game matches the mockup image closely:
1. "hero.png" (aspectRatio: "1:1"): The main player character from the mockup, facing right or front-3/4, cute/polished game sprite style, isolated in the center on a pure solid flat #FF00FF magenta background (or #00FF00 green if the character is pink/magenta), NO floor shadow, NO text.
2. "enemy.png" (aspectRatio: "1:1"): The main obstacle/enemy from the mockup, isolated in the center on a pure solid flat #FF00FF magenta background (or #00FF00 green if pink/magenta), NO floor shadow, NO text.
3. "item.png" (aspectRatio: "1:1"): The main collectible coin/star/gem from the mockup, isolated in the center on a pure solid flat #FF00FF magenta background, NO floor shadow, NO text.
4. "bg.png" (aspectRatio: "9:16"): The clean mobile portrait game background scenery matching the mockup's sky, clouds, hills, and atmosphere, WITHOUT any characters, UI buttons, text, or HUD.

Return ONLY valid JSON:
{
  "assets": [
    { "id": "hero", "filename": "hero.png", "aspectRatio": "1:1", "transparent": true, "prompt": "..." },
    { "id": "enemy", "filename": "enemy.png", "aspectRatio": "1:1", "transparent": true, "prompt": "..." },
    { "id": "item", "filename": "item.png", "aspectRatio": "1:1", "transparent": true, "prompt": "..." },
    { "id": "bg", "filename": "bg.png", "aspectRatio": "9:16", "transparent": false, "prompt": "..." }
  ]
}

--- SPECIFICATION ---
${specText.slice(0, 4000)}`;

  const parts = [{ text: prompt }];
  if (imageInfo?.base64) {
    parts.push({ inlineData: { mimeType: imageInfo.mimeType || 'image/jpeg', data: imageInfo.base64 } });
  }

  for (const model of models) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { temperature: 0.3, responseMimeType: 'application/json' },
        }),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed.assets) && parsed.assets.length) {
        return parsed.assets;
      }
    } catch (e) {
      console.warn(`Asset planning failed on ${model}: ${e.message}`);
    }
  }
  return [];
}

async function generateImageAsset(asset, referenceImageInfo, outPath) {
  const models = [
    'gemini-nano-banana-2.1',
    'gemini-3.1-flash-image',
    'gemini-3.1-flash-lite-image',
    'gemini-2.5-flash-image',
  ];
  const parts = [
    {
      text: `Using the attached reference game screenshot for exact art style, color palette, and character design consistency: ${asset.prompt}`,
    },
  ];
  if (referenceImageInfo?.base64) {
    parts.push({
      inlineData: {
        mimeType: referenceImageInfo.mimeType || 'image/jpeg',
        data: referenceImageInfo.base64,
      },
    });
  }

  for (const model of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        console.log(`Generating ${asset.filename} with ${model} (attempt ${attempt}/2)...`);
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: {
              responseModalities: ['IMAGE'],
              imageConfig: { aspectRatio: asset.aspectRatio || '1:1' },
            },
          }),
        });
        if (!res.ok) {
          const errText = await res.text();
          console.warn(`Image gen failed (${model} ${res.status}): ${errText}`);
          if (res.status === 503 || res.status === 429) {
            await new Promise((r) => setTimeout(r, 4000 * attempt));
            continue;
          }
          break;
        }
        const data = await res.json();
        const outParts = data.candidates?.[0]?.content?.parts || [];
        const imgPart = outParts.find((p) => p.inlineData?.data);
        if (imgPart) {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, Buffer.from(imgPart.inlineData.data, 'base64'));
          console.log(`Saved asset: ${outPath}`);
          return true;
        }
      } catch (err) {
        console.warn(`Image gen error (${model}): ${err.message}`);
      }
    }
  }
  return false;
}

async function generateHtmlWithGemini(specText, folderName, imageInfo, assets, usingDriveParts = false) {
  const models = ['gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite'];
  let assetListText = '';
  if (usingDriveParts && assets.length) {
    assetListText = `DRIVE PART ASSETS IN ./assets/ (MANDATORY TO LOAD AND RENDER VIA CANVAS drawImage!):
${assets.map((a) => '- "./assets/' + a.filename + '" (' + a.id + ', Drive file: ' + a.driveName + ')').join('\n')}

SPRITE SHEET SLICING & CHROMA-KEY SPECIFICATION:
1. Background: Draw "./assets/bg.*" covering the full 360x640 Canvas.
2. Character Sheet "./assets/chars.*": A 2x2 grid sprite sheet.
   - Top-left (0,0): Hero / Player / Manager
   - Top-right (w/2, 0): Target / Collectible / Burger
   - Bottom-left (0, h/2): Obstacle / Enemy
   - Bottom-right (w/2, h/2): Stamp / Special / Fever reward
   Slice each quadrant using ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh).
3. UI Buttons Sheet "./assets/ui.*": A 5-button horizontal strip divided into 5 equal columns (w/5 each):
   - Columns 0..2: Bottom 3 booster buttons
   - Column 3: Pause button
   - Column 4: Shop button
   Slice each button using ctx.drawImage(img, i * (img.width / 5), 0, img.width / 5, img.height, dx, dy, dw, dh).
4. Transparent Sprite Helper loadSprite(src):
   Draw image to offscreen canvas. Check pixel (0,0) alpha. If alpha === 0, use directly. If alpha > 0, perform edge BFS flood-fill keying matching outer border color (distance < 65, feathered 45-75) so inner whites stay intact.
5. Always keep Canvas 2D vector fallback ONLY while images are loading (img.complete === false). Once loaded, the images MUST be used!`;
  } else if (assets.length) {
    assetListText = `AVAILABLE AI-GENERATED IMAGE ASSETS IN ./assets/ (USE THESE IN THE GAME!):
${assets.map((a) => '- "./assets/' + a.filename + '" (' + a.id + ', transparent_chroma_key: ' + a.transparent + ')').join('\n')}

CRITICAL SPRITE LOADING & CHROMA-KEY TRANSPARENCY HELPER:
- Load "./assets/bg.png" (if listed) and draw it as the scrolling/layered background with cover scaling.
- For sprite assets (hero.png, enemy.png, item.png) where transparent_chroma_key is true, they were generated on a solid flat background color. You MUST write a clean JS helper loadTransparentSprite(src) that draws the image onto an offscreen canvas, samples the corner pixel (0,0) as the background color, and runs a fast edge flood-fill (BFS from all 4 outer borders) setting connected background-colored pixels (color distance < 65, with soft alpha feathering between 45 and 75) to alpha = 0 so interior white eyes/highlights stay 100% intact!
- Always keep a Canvas 2D fallback drawing if an image hasn't finished loading yet.`;
  } else {
    assetListText = `No external image files were generated; use rich layered Canvas 2D vector illustration.`;
  }

  const prompt = `You are a top-tier HTML5 Canvas mobile casual game developer and UI/UX artist.
Based on the attached REFERENCE MOCKUP SCREENSHOT IMAGE, the AI-generated game assets, and the Japanese game specification document (${folderName}), build a complete, polished, visually stunning HTML5/Canvas game.

${assetListText}

CRITICAL VISUAL & QUALITY REQUIREMENTS:
1. **Faithfully Reproduce the Attached Mockup Image**:
   - Match its exact color palette, HUD layout, ribbon banners, star badges, coin counters, rainbow FEVER gauge, and bottom 3 booster buttons!
   - Render the AI-generated character, enemy, collectible, and background images seamlessly into the Canvas 2D scene with smooth bobbing/squash-and-stretch animation, drop shadows, sparkles, and bold outlined pop-up typography (strokeText + fillText).
2. **Architecture & Controls**:
   - Output ONLY raw HTML starting with <!DOCTYPE html> and ending with </html> (no markdown fences, no explanations).
   - Fixed 9:16 mobile portrait logical resolution (360x640), cleanly scaled with devicePixelRatio for razor-sharp rendering on mobile & desktop, centered with touch-action: none.
   - Implement ALL core mechanics, the 3 game improvements, working FEVER mode, working 3 bottom booster buttons, procedural Web Audio API sound effects, Start screen, and Retry/Next Stage flow with localStorage high score.

--- SPECIFICATION DOCUMENT ---
${specText}`;

  const parts = [{ text: prompt }];
  if (imageInfo && imageInfo.base64) {
    parts.push({
      inlineData: {
        mimeType: imageInfo.mimeType || 'image/jpeg',
        data: imageInfo.base64,
      },
    });
  }
  if (usingDriveParts) {
    for (const asset of assets) {
      if (asset.base64) {
        parts.push({
          inlineData: { mimeType: asset.mimeType || 'image/png', data: asset.base64 },
        });
      }
    }
  }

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
            contents: [{ parts }],
            generationConfig: { temperature: 0.4, maxOutputTokens: 32768 },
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
              const chunkParts = chunk.candidates?.[0]?.content?.parts || [];
              for (const part of chunkParts) {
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
  const manualTarget = process.env.TARGET_DATE && /^\d{8}$/.test(process.env.TARGET_DATE);
  const targetDate = getTodayJST();
  const outDir = path.join(process.cwd(), 'games', targetDate);
  const outFile = path.join(outDir, 'index.html');

  if (fs.existsSync(outFile) && !manualTarget) {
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

  const images = await driveQuery(
    token,
    `'${targetFolder.id}' in parents and mimeType contains 'image/' and trashed = false`
  );
  const validImages = images.filter((img) => !img.name.startsWith('【旧_'));
  let imageInfo = null;
  const mockupDocImage =
    validImages.find((img) => img.name.startsWith('【画面イメージ】')) ||
    validImages.find((img) => !img.name.startsWith('【パーツ_'));
  if (mockupDocImage) {
    console.log(`Found mockup image: ${mockupDocImage.name} (${mockupDocImage.mimeType})`);
    const base64 = await downloadDriveFileBase64(token, mockupDocImage.id);
    imageInfo = { mimeType: mockupDocImage.mimeType, base64 };
  }

  const driveParts = [];
  const bgPart = validImages.find((img) => img.name.startsWith('【パーツ_背景'));
  const charsPart = validImages.find((img) => img.name.startsWith('【パーツ_キャラ'));
  const uiPart = validImages.find((img) => img.name.startsWith('【パーツ_UI'));

  fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });

  if (bgPart) {
    const bgExt = bgPart.mimeType === 'image/png' ? 'bg.png' : 'bg.jpg';
    const base64 = await downloadDriveFileBase64(token, bgPart.id);
    fs.writeFileSync(path.join(outDir, 'assets', bgExt), Buffer.from(base64, 'base64'));
    driveParts.push({ id: 'bg', filename: bgExt, mimeType: bgPart.mimeType, base64, driveName: bgPart.name });
    console.log(`Saved Drive asset: ${bgExt}`);
  }

  if (charsPart) {
    const charsExt = charsPart.mimeType === 'image/png' ? 'chars.png' : 'chars.jpg';
    const base64 = await downloadDriveFileBase64(token, charsPart.id);
    fs.writeFileSync(path.join(outDir, 'assets', charsExt), Buffer.from(base64, 'base64'));
    driveParts.push({ id: 'chars', filename: charsExt, mimeType: charsPart.mimeType, base64, driveName: charsPart.name });
    console.log(`Saved Drive asset: ${charsExt}`);
  }

  if (uiPart) {
    const uiExt = uiPart.mimeType === 'image/png' ? 'ui.png' : 'ui.jpg';
    const base64 = await downloadDriveFileBase64(token, uiPart.id);
    fs.writeFileSync(path.join(outDir, 'assets', uiExt), Buffer.from(base64, 'base64'));
    driveParts.push({ id: 'ui', filename: uiExt, mimeType: uiPart.mimeType, base64, driveName: uiPart.name });
    console.log(`Saved Drive asset: ${uiExt}`);
  }

  const specText = await exportGoogleDocText(token, docs[0].id);
  console.log(`Exported spec doc (${specText.length} chars). Planning visual assets...`);

  let finalAssets = [];
  const usingDriveParts = driveParts.length > 0;
  if (usingDriveParts) {
    console.log(`Using ${driveParts.length} Drive part assets directly.`);
    finalAssets = driveParts;
  } else {
    const plannedAssets = await planVisualAssets(specText, targetFolder.name, imageInfo);
    for (const asset of plannedAssets) {
      const assetPath = path.join(outDir, 'assets', asset.filename);
      const ok = await generateImageAsset(asset, imageInfo, assetPath);
      if (ok) finalAssets.push(asset);
    }
  }
  console.log(`Ready with ${finalAssets.length} image assets (usingDriveParts: ${usingDriveParts}). Generating HTML5 game...`);

  const gameHtml = await generateHtmlWithGemini(specText, targetFolder.name, imageInfo, finalAssets, usingDriveParts);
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
