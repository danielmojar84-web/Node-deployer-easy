// node-runner-express.js
// Single-file Node.js + Express app that accepts a ZIP upload of a project folder,
// stores it, saves metadata, and (optionally) runs build/start commands.
// WARNING: Running arbitrary uploaded code on a public server is dangerous.
// Only run this on a trusted, isolated host (local machine, private VPS, or inside Docker).

/**
 * Features:
 * - Web form: Upload .zip containing one project folder (e.g. a Node.js project)
 * - Fields: Web name, Build command, Start command, Deploy checkbox
 * - Saves extracted project to ./sites/<webName>-<uuid>/
 * - Saves metadata in metadata.json
 * - If "Deploy" is checked, runs commands inside the project's folder:
 *     npm install (automatically), then build command (if provided), then start command.
 * - Logs output to files under the site folder (build.log, start.log)
 *
 * Recommended safer deployment: use Docker, or run this app locally only.
 */

const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const path = require('path');
const os = require('os');
const fs = require('fs-extra');
const { v4: uuidv4 } = require('uuid');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Ensure base folders
fs.ensureDirSync(path.join(__dirname, 'sites'));
fs.ensureDirSync(path.join(__dirname, 'uploads'));

// Multer setup for single zip file
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, path.join(__dirname, 'uploads'));
  },
  filename: function (req, file, cb) {
    const name = `${Date.now()}-${file.originalname}`;
    cb(null, name);
  }
});
const upload = multer({ storage: storage, fileFilter: (req, file, cb) => {
  if (!file.originalname.match(/\.zip$/i)) {
    return cb(new Error('Only .zip files are allowed'), false);
  }
  cb(null, true);
}});

app.use(express.urlencoded({ extended: true }));
app.use('/static', express.static(path.join(__dirname, 'static')));

// Simple home / upload form
app.get('/', (req, res) => {
  res.render('index');
});

app.post('/upload', upload.single('projectZip'), async (req, res) => {
  try {
    const { webName, buildCmd, startCmd, deploy } = req.body;
    if (!req.file) return res.status(400).send('No file uploaded. Upload a .zip of your project.');
    if (!webName) return res.status(400).send('Web name is required.');

    const id = uuidv4();
    const siteDir = path.join(__dirname, 'sites', `${webName.replace(/[^a-z0-9-_]/gi, '_')}-${id}`);
    await fs.ensureDir(siteDir);

    // Extract zip
    const zip = new AdmZip(req.file.path);
    zip.extractAllTo(siteDir, true);

    // Save metadata
    const metadata = {
      id,
      webName,
      uploadedAt: new Date().toISOString(),
      buildCmd: buildCmd || '',
      startCmd: startCmd || '',
      deployed: !!deploy,
      sourceZip: req.file.filename
    };
    await fs.writeJson(path.join(siteDir, 'metadata.json'), metadata, { spaces: 2 });

    // Optionally run build & start (DANGEROUS: user must run this app in a safe environment)
    if (deploy) {
      // Install dependencies first (if package.json exists)
      const hasPkg = await fs.pathExists(path.join(siteDir, 'package.json'));

      // Helper: run a command and log to file
      const runCmd = (cmd, args, cwd, logfile) => {
        return new Promise((resolve, reject) => {
          const out = fs.createWriteStream(logfile, { flags: 'a' });
          const child = spawn(cmd, args, { cwd, shell: false, env: process.env });

          child.stdout.on('data', chunk => out.write(chunk));
          child.stderr.on('data', chunk => out.write(chunk));

          child.on('close', code => {
            out.write(`\nProcess exited with code ${code} at ${new Date().toISOString()}\n`);
            out.end();
            if (code === 0) resolve(code); else reject(new Error(`Exit code ${code}`));
          });
        });
      };

      (async () => {
        try {
          if (hasPkg) {
            // Run npm install
            const installLog = path.join(siteDir, 'install.log');
            await runCmd('npm', ['install', '--no-audit', '--no-fund'], siteDir, installLog);
          }

          if (buildCmd) {
            const buildLog = path.join(siteDir, 'build.log');
            // Note: split build command by spaces for spawn; if user needs shell features, adjust or use shell:true
            await runCmd('sh', ['-c', buildCmd], siteDir, buildLog);
          }

          if (startCmd) {
            // Start command: we will start it detached so the server can continue. We log to start.log
            const startLog = path.join(siteDir, 'start.log');
            // Use nohup + sh -c to start in background on most Linux environments
            const cmd = `nohup sh -c "${startCmd}" > ${startLog} 2>&1 & echo $!`;
            // Run via shell so backgrounding works
            const result = spawn('sh', ['-c', cmd], { cwd: siteDir, detached: true });
            // capture PID when ready
            result.stdout.on('data', d => {
              const pid = d.toString().trim();
              metadata.runningPid = pid;
              fs.writeJsonSync(path.join(siteDir, 'metadata.json'), metadata, { spaces: 2 });
            });
            result.on('error', e => {
              fs.appendFileSync(startLog, `\nFailed to start: ${e.message}\n`);
            });
          }
        } catch (err) {
          // Save error to metadata
          metadata.lastError = err.message;
          await fs.writeJson(path.join(siteDir, 'metadata.json'), metadata, { spaces: 2 });
        }
      })();
    }

    res.send(`Uploaded and extracted to <code>${siteDir}</code>. Metadata saved. Deploy requested: ${!!deploy}`);
  } catch (err) {
    console.error(err);
    res.status(500).send('Upload failed: ' + err.message);
  }
});

// List sites
app.get('/sites', async (req, res) => {
  const sitesRoot = path.join(__dirname, 'sites');
  const names = await fs.readdir(sitesRoot);
  const list = [];
  for (const name of names) {
    const metaPath = path.join(sitesRoot, name, 'metadata.json');
    if (await fs.pathExists(metaPath)) {
      const meta = await fs.readJson(metaPath);
      list.push({ name, meta });
    }
  }
  res.render('sites', { list });
});

// Serve logs & files for a site (basic, no auth)
app.get('/site/:name/log/:file', async (req, res) => {
  const file = path.join(__dirname, 'sites', req.params.name, req.params.file);
  if (!file.startsWith(path.join(__dirname, 'sites'))) return res.status(400).send('Bad path');
  if (!(await fs.pathExists(file))) return res.status(404).send('Not found');
  res.sendFile(file);
});

// Views (EJS) -- keep lightweight inline templates
const viewsDir = path.join(__dirname, 'views');
fs.ensureDirSync(viewsDir);

// index.ejs
const indexEjs = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Node Runner - Upload Project</title>
  <style>body{font-family:Arial;margin:40px}label{display:block;margin-top:8px}input[type=text],textarea{width:100%;padding:8px}</style>
</head>
<body>
  <h1>Upload Node.js project (.zip)</h1>
  <form action="/upload" method="post" enctype="multipart/form-data">
    <label>Web name (will be used as folder name)
      <input type="text" name="webName" required placeholder="my-site">
    </label>
    <label>Build command (optional)
      <input type="text" name="buildCmd" placeholder="npm run build">
    </label>
    <label>Start command (optional)
      <input type="text" name="startCmd" placeholder="npm start">
    </label>
    <label>
      <input type="checkbox" name="deploy" value="1"> Deploy after upload (run install/build/start)
    </label>
    <label>Project zip (one .zip containing the project folder)
      <input type="file" name="projectZip" accept=".zip" required>
    </label>
    <button type="submit">Upload</button>
  </form>
  <hr>
  <a href="/sites">View uploaded sites</a>
  <p style="color:#a00">Warning: This service runs commands on the host. Run only on a private machine. Use Docker/systemd/PM2 for production.</p>
</body>
</html>`;

// sites.ejs
const sitesEjs = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Uploaded Sites</title>
  <style>body{font-family:Arial;margin:40px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:8px}</style>
</head>
<body>
  <h1>Uploaded Sites</h1>
  <table>
    <tr><th>Folder</th><th>Web name</th><th>Uploaded</th><th>Deployed</th><th>Actions</th></tr>
    <% for(const item of list) { %>
      <tr>
        <td><%= item.name %></td>
        <td><%= item.meta.webName %></td>
        <td><%= item.meta.uploadedAt %></td>
        <td><%= item.meta.deployed %></td>
        <td>
          <a href="/site/<%= item.name %>/log/install.log">install.log</a> |
          <a href="/site/<%= item.name %>/log/build.log">build.log</a> |
          <a href="/site/<%= item.name %>/log/start.log">start.log</a>
        </td>
      </tr>
    <% } %>
  </table>
  <p><a href="/">Upload another</a></p>
</body>
</html>`;

fs.writeFileSync(path.join(viewsDir, 'index.ejs'), indexEjs);
fs.writeFileSync(path.join(viewsDir, 'sites.ejs'), sitesEjs);

// Static (basic CSS) dir
fs.ensureDirSync(path.join(__dirname, 'static'));

app.listen(PORT, () => {
  console.log(`Node Runner app listening on http://localhost:${PORT}`);
});

/*
Package.json (suggested)
{
  "name": "node-runner",
  "version": "1.0.0",
  "main": "node-runner-express.js",
  "scripts": {
    "start": "node node-runner-express.js"
  },
  "dependencies": {
    "adm-zip": "^0.5.9",
    "ejs": "^3.1.10",
    "express": "^4.18.2",
    "fs-extra": "^11.1.1",
    "multer": "^1.4.5-lts.1",
    "uuid": "^9.0.0"
  }
}

How to run:
1) Save this file and package.json in a folder.
2) npm install
3) node node-runner-express.js
4) Open http://localhost:3000 and upload a .zip

Security notes:
- This app will run arbitrary commands inside uploaded project folders if you check "Deploy".
- Only run on a trusted local machine or inside a locked-down container. Prefer Docker.
- For production: require auth, limit resource usage, run each build in a container/sandbox.
*/
