#requires -Version 5.1

function Get-DshHome {
    if ([string]::IsNullOrWhiteSpace($env:DSH_HOME)) {
        return (Join-Path $env:USERPROFILE '.dsh')
    }
    return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:DSH_HOME)
}

function Assert-OfficeHome([string]$Root) {
    $rules = Join-Path $Root 'AGENTS.md'
    if ([IO.File]::Exists((Join-Path $Root 'plugin-sync\dsh-env-sync\skills-managed.json')) -or
        ([IO.File]::Exists($rules) -and [IO.File]::ReadAllText($rules) -match 'dsh-env-(sync|release)')) {
        throw '检测到独立的双机同步配置。此入口仅适用于办公版，个人环境请用原有升级方式。'
    }
}

function Get-OfficeCapabilities([string]$Directory, [array]$Pins) {
    # This list describes public features, never download sources, commands or paths.
    $catalog = [IO.File]::ReadAllText((Join-Path $Directory 'office-capabilities.json')) | ConvertFrom-Json
    if ($catalog.plugins -isnot [array] -or !$catalog.plugins.Count -or $catalog.plugins.Count -ne $Pins.Count) {
        throw '办公功能清单与安装项不一致。请核对完整介质。'
    }
    $seen = @{}; $slots = @{}
    foreach ($spec in $catalog.plugins) {
        $name = $spec.name
        if ($name -isnot [string] -or $name -cnotmatch '\A(?:@[a-z0-9-]+/)?[a-z0-9-]+\z' -or $seen.ContainsKey($name) -or
            @($Pins | Where-Object { $_.Name -ceq $name }).Count -ne 1) { throw "办公插件缺失、重复或未核准：$name" }
        $pin = $Pins | Where-Object { $_.Name -ceq $name }
        if ($spec.version -isnot [string] -or $spec.version -cne $pin.Version) { throw "办公版插件版本与功能清单不一致：$name" }
        $seen[$name] = $true
        if ($spec.PSObject.Properties['slots']) {
            if ($spec.slots -isnot [array]) { throw "界面清单格式有误：$name" }
            foreach ($slot in $spec.slots) {
                foreach ($field in 'name','id','feature') {
                    if ($slot.$field -isnot [string] -or [string]::IsNullOrWhiteSpace($slot.$field) -or $slot.$field -match '[\x00-\x1f]') { throw "界面清单字段有误：$name / $field" }
                }
                $key = $slot.name + "`n" + $slot.id
                if ($slots.ContainsKey($key) -or ($slot.PSObject.Properties['conditional'] -and $slot.conditional -isnot [bool])) { throw "界面清单重复或条件错误：$name" }
                $slots[$key] = $true
            }
        }
        foreach ($field in 'features','entries','tools') {
            if ($field -ne 'features' -and !$spec.PSObject.Properties[$field]) { continue }
            $values = $spec.$field
            if ($values -isnot [array] -or ($field -eq 'features' -and !$values.Count) -or @($values | Select-Object -Unique).Count -ne $values.Count) { throw "功能清单格式有误：$name / $field" }
            foreach ($value in $values) {
                if ($value -isnot [string] -or [string]::IsNullOrWhiteSpace($value) -or $value -match '[\x00-\x1f]' -or
                    ($field -ne 'features' -and $value -cnotmatch '\A[\w.@/:-]+\z')) { throw "功能清单含无效项目：$name / $field" }
            }
        }
    }
    return $catalog
}

function Resolve-DesktopCandidates([string[]]$Candidates) {
    foreach ($candidate in $Candidates) {
        if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
        $path = [Environment]::ExpandEnvironmentVariables($candidate.Trim().Trim('"'))
        if ($path -notmatch '^(?:[a-z]:[/\\]|\\\\)') { continue }
        if ((Test-Path -LiteralPath (Join-Path $path 'DeepSeek Harness.exe') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $path 'resources\app.asar') -PathType Leaf)) {
            (Get-Item -LiteralPath $path).FullName.TrimEnd('\', '/')
        }
    }
}

function Get-DesktopInstallDir([string]$RequestedDir) {
    if ($RequestedDir) {
        $explicit = @(Resolve-DesktopCandidates @($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($RequestedDir)))
        if ($explicit.Count -eq 1) { return $explicit[0] }
        throw "-DesktopInstallDir 不是有效的 Desktop 软件目录：$RequestedDir（需要 DeepSeek Harness.exe 和 resources\app.asar）。"
    }

    $live = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Path) { Split-Path -Parent $_.Path }
    })
    if ($env:DSH_NODE_EXECUTABLE -match '(?i)[\\/]DeepSeek Harness\.exe$') {
        $live += Split-Path -Parent $env:DSH_NODE_EXECUTABLE
    }
    $roots = @(Resolve-DesktopCandidates $live | Sort-Object -Unique)
    if ($roots.Count -eq 1) { return $roots[0] }
    if ($roots.Count -gt 1) { throw "检测到多套 Desktop：$($roots -join '；')。请用 -DesktopInstallDir 指定要使用的软件目录。" }

    $registered = @(Get-ItemProperty -Path @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    ) -ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'DeepSeek Harness' | ForEach-Object {
        $_.InstallLocation
        # Some installers leave InstallLocation blank. These fields are paths or command lines; never execute them.
        foreach ($entry in @($_.DisplayIcon, $_.UninstallString)) {
            if ($entry -match '^\s*"?(.+?[\\/](?:Uninstall )?DeepSeek Harness\.exe)(?="|\s|,|$)') {
                Split-Path -Parent $Matches[1]
            }
        }
    })
    if ($env:LOCALAPPDATA) { $registered += Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness' }
    foreach ($programFiles in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if ($programFiles) { $registered += Join-Path $programFiles 'DeepSeek Harness' }
    }
    # User and common Start Menu shortcuts cover portable/nonstandard installs without registry metadata.
    $shortcutPaths = @(foreach ($folder in 'Programs', 'CommonPrograms') {
        $base = [Environment]::GetFolderPath($folder)
        if ($base) {
            Join-Path $base 'DeepSeek Harness.lnk'
            Join-Path $base 'DeepSeek Harness\DeepSeek Harness.lnk'
        }
    }) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
    if ($shortcutPaths) {
        try {
            $shell = New-Object -ComObject WScript.Shell
            foreach ($lnk in $shortcutPaths) {
                $target = $shell.CreateShortcut($lnk).TargetPath
                if ($target -match '(?i)[\\/]DeepSeek Harness\.exe$') { $registered += Split-Path -Parent $target }
            }
        } catch {
            Write-Verbose "Unable to read Desktop shortcut: $($_.Exception.Message)"
        }
    }
    $roots = @(Resolve-DesktopCandidates $registered | Sort-Object -Unique)
    if ($roots.Count -eq 1) { return $roots[0] }
    if ($roots.Count -gt 1) { throw "检测到多套 Desktop：$($roots -join '；')。请用 -DesktopInstallDir 指定要使用的软件目录。" }
    throw '找不到 DeepSeek Harness Desktop。若已安装到自定义位置，请用 -DesktopInstallDir 指定软件目录，不要指定 profile 目录。'
}

function Assert-DesktopClosed {
    if (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) {
        throw 'Desktop 仍在运行。请从右下角托盘彻底退出 Desktop，再重跑脚本。'
    }
}

function Get-DesktopPatchPath([string]$DshHome, [switch]$ReadOnly) {
    $dir = Join-Path $DshHome 'profiles\desktop'
    $patch = Join-Path $dir 'cordis.patch.yml'
    if (-not (Test-Path -LiteralPath (Join-Path $dir 'package.json') -PathType Leaf) -or
        -not (Test-Path -LiteralPath $patch -PathType Leaf)) {
        throw 'Desktop 尚未初始化。请打开 Desktop 等主界面加载完，从右下角托盘彻底退出，再重跑脚本。'
    }
    if (-not $ReadOnly) { Assert-DesktopClosed }
    return $patch
}

function Invoke-DesktopPatch {
    param(
        [string]$DesktopRoot,
        [string]$Path,
        [ValidateSet('Normalize', 'FindPlaywright', 'InspectPlaywright', 'AddPlaywright', 'RepairPlaywright', 'ProbePlaywright', 'OfficeModels', 'CheckModels', 'CheckBundle', 'OfficeToolbox', 'CheckRegistry', 'CheckCompaction', 'CheckMemo', 'CheckOffice', 'SetOfficePolicy', 'CheckOfficePolicy')][string]$Action,
        [object]$BundleManifest,
        [hashtable]$Provider,
        [System.Collections.IDictionary]$PlaywrightConfig,
        [string]$HomePatchPath,
        [string]$ExpectedRevision
    )

    # Only Desktop's Electron Node mode can resolve the packages inside app.asar.
    $params = @{ action = $Action; config = $PlaywrightConfig; home = $HomePatchPath; revision = $ExpectedRevision }
    if ($Action -eq 'CheckBundle') {
        $params.bundle = @{}
        foreach ($field in 'name','version','engines','peerDependencies') {
            if ($BundleManifest.PSObject.Properties[$field]) { $params.bundle[$field] = $BundleManifest.$field }
        }
    }
    if ($Action -eq 'CheckRegistry') { $params.registry = $Provider }
    if ($Action -eq 'CheckMemo') { $params.memo = $Provider.name }
    if ($Action -eq 'CheckOffice') { $params.kit = $PSScriptRoot; $params.snapshot = $Provider.snapshot }
    if ($Action -in 'OfficeModels','CheckModels') {
        $params.models = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'office-models.json')) | ConvertFrom-Json
        $params.provider = $Provider
    }
    $inputJson = $params | ConvertTo-Json -Compress -Depth 8
    $js = @'
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const load = createRequire(path.join(process.argv[2], 'package.json'));
const file = process.argv[3];
const { isDeepStrictEqual } = require('node:util');
const { createHash } = require('node:crypto');
const plugin = '@deepseek-ai/dsh-mcp-client';
const serverId = 'mcp-playwright';
// This fixed source is recognized in the persisted row, not read from user YAML and run here.
const launcher = "for (const key of Object.keys(process.env)) if (/^PLAYWRIGHT_/i.test(key)) delete process.env[key]; require(process.argv[1]);";

async function update() {
  if (input.action === 'CheckRegistry') {
    const { name, version, spec, integrity } = input.registry;
    const semver = load('semver');
    if (!spec.trim() || !semver.satisfies(version, spec)) return 'unknown';
    const lock = load('yaml').parse(fs.readFileSync(file, 'utf8'), { maxAliasCount: 50 });
    const dep = lock?.importers?.['.']?.dependencies?.[name];
    if (dep?.specifier !== spec || typeof dep.version !== 'string' || dep.version.split('(')[0] !== version) return 'unknown';
    const resolution = lock.packages?.[`${name}@${version}`]?.resolution;
    if (resolution?.integrity !== integrity || (resolution.tarball &&
        resolution.tarball !== `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`)) return 'unknown';
    return 'verified';
  }
  if (input.action === 'CheckBundle') {
    // Use Desktop's own declaration check when available. Never load plugin code or grant exemptions.
    let boot;
    try { boot = load('@deepseek-ai/dsh-app-boot'); } catch { return 'unknown'; }
    if (typeof boot.evaluatePluginCompatibility !== 'function') return 'unknown';
    return boot.evaluatePluginCompatibility(input.bundle) ? 'incompatible' : 'accepted';
  }
  if (input.action === 'ProbePlaywright') {
    const { Client } = load('@modelcontextprotocol/client');
    const { StdioClientTransport } = load('@modelcontextprotocol/client/stdio');
    const cfg = input.config;
    // Exercise the same launcher as the persisted MCP row, including inherited Playwright overrides.
    // The caller supplies only generated launch args pointing at a disposable browser data dir.
    const args = ['-e', launcher, '--', ...cfg.args];
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(NODE_|ELECTRON_|DSH_)/i.test(key) && !/KEY|PASSWORD|SECRET|TOKEN/i.test(key)));
    const transport = new StdioClientTransport({ command: cfg.command, args,
      cwd: cfg.cwd, env, stderr: 'pipe' });
    transport.stderr.resume();
    const client = new Client({ name: 'dsh-office-playwright-check', version: '1.0.0' },
      { capabilities: {}, versionNegotiation: { mode: 'auto' } });
    const options = { signal: AbortSignal.timeout(45_000) };
    const title = 'DSH Office Browser Check';
    let stage = 'initialize';
    try {
      await client.connect(transport, options);
      stage = 'tools/list';
      const list = await client.request({ method: 'tools/list' }, options);
      if (!list.tools.some(tool => tool.name === 'browser_navigate') ||
          !list.tools.some(tool => tool.name === 'browser_close')) throw new Error('Missing browser tools');
      stage = 'headless browser navigation';
      const result = await client.request({ method: 'tools/call', params: {
        name: 'browser_navigate', arguments: { url: 'data:text/html,' + encodeURIComponent(`<title>${title}</title><h1>${title}</h1>`) },
      } }, options);
      if (result.isError || !result.content?.some(item => item.type === 'text' && item.text.includes(title))) {
        throw new Error('Unexpected browser response');
      }
      stage = 'browser close';
      const closed = await client.request({ method: 'tools/call', params: { name: 'browser_close', arguments: {} } }, options);
      if (closed.isError) throw new Error('Browser close failed');
      return 'verified';
    } catch {
      // A child error can contain proxy URLs or credentials. Keep only the failed stage.
      throw new Error(`Playwright MCP verification failed at ${stage}`);
    } finally {
      await client.close();
    }
  }
  const yaml = load('yaml');
  function parse(text) {
    const doc = yaml.parseDocument(text, {
      prettyErrors: false,
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }]
    });
    if (doc.errors.length) throw new Error(`Invalid YAML (${doc.errors[0].code})`);
    if (!yaml.isSeq(doc.contents) || !doc.contents.items.every(yaml.isMap)) {
      throw new Error('Expected a YAML sequence of Cordis patches');
    }
    return doc;
  }
  function resolve(node, doc) { return yaml.isAlias(node) ? node.resolve(doc) : node; }
  // A user override of either generation of the overlay must survive migration.
  // Check both user layers, never execute expressions or import plugin code.
  function compactionChoice() {
    let choice = 'clear';
    try {
      for (const p of [file, input.home]) {
        if (!p || !fs.existsSync(p)) continue;
        const doc = parse(fs.readFileSync(p, 'utf8'));
        yaml.visit(doc, { Map(_k, row) {
          const id = resolve(row.get('id', true), doc)?.value;
          const name = resolve(row.get('name', true), doc)?.value;
          if (['@local/dsh-harness-enhanced/compaction','@local/dsh-harness-enhanced/preset-overlay'].includes(name)) {
            choice = 'legacy-reference';
          } else if (choice === 'legacy-reference') return;
          else if (['harness-compaction','harness-enhanced-preset-overlay'].includes(id) || name === '@local/dsh-harness-compaction') {
            const disabled = resolve(row.get('disabled', true), doc);
            if (disabled?.value === true && !disabled.tag) choice = 'disabled';
            else if (choice === 'clear' && (disabled?.value !== false || disabled.tag || row.has('config') || row.has('name') || row.has('remove'))) choice = 'custom';
          } else if (choice === 'clear' && (row.has('<<') || name === 'cordis:include' || name === '@deepseek-ai/cordis-plugin-include')) choice = 'custom';
        } });
      }
      return choice;
    } catch { return 'custom'; }
  }
  if (input.action === 'CheckCompaction') return compactionChoice();
  if (input.action === 'CheckMemo') {
    // A removed bundle can still have a disabled row, a generated view or a custom override.
    const name = input.memo, id = name + ':memo';
    const profile = path.dirname(file), home = path.dirname(input.home);
    for (const root of [home,profile]) {
      if (fs.existsSync(path.join(root,'created-plugins',name.slice('@dsh-local/view-'.length)))) return 'custom';
    }
    const conflict = p => {
      const doc = parse(fs.readFileSync(p,'utf8'));
      let custom = false;
      yaml.visit(doc,{Map(_key,row) {
        const key = resolve(row.get('id',true),doc), mod = resolve(row.get('name',true),doc);
        const remove = resolve(row.get('remove',true),doc);
        if (key?.tag || mod?.tag || key?.value === id || key?.value === 'include:'+id ||
            [name,'cordis:include','@deepseek-ai/cordis-plugin-include'].includes(mod?.value) ||
            row.has('<<') || remove?.value === id || (yaml.isSeq(remove) && remove.items.some(item=>resolve(item,doc)?.value===id))) custom = true;
      }});
      return custom;
    };
    for (const p of [file,input.home]) if (fs.existsSync(p) && conflict(p)) return 'custom';
    // An alias can own the same package or insert the same row even when the canonical key is absent.
    const pkg = JSON.parse(fs.readFileSync(path.join(profile,'package.json'),'utf8').replace(/^\uFEFF/,''));
    const selected = pkg.dsh?.profile?.bundles ?? [];
    const keys = new Set(selected), links = new Set();
    for (const group of ['dependencies','devDependencies','optionalDependencies','peerDependencies']) {
      for (const [key,spec] of Object.entries(pkg[group]??{})) {
        if (key === name) continue;
        if (typeof spec === 'string' && (spec === 'npm:'+name || spec.startsWith('npm:'+name+'@'))) return 'custom';
        if (typeof spec === 'string' && /^\s*link:/i.test(spec)) links.add(key);
        keys.add(key);
      }
    }
    for (const key of keys) {
      if (key === name) continue;
      if (typeof key !== 'string' || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(key)) return 'custom';
      const dir = path.join(profile,'node_modules',key);
      const stat = fs.lstatSync(dir,{throwIfNoEntry:false});
      if (!stat) { if (links.has(key)) return 'custom'; continue; }
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(dir);
        if (/^[\\/]{2}/.test(target)) return 'custom';
      }
      const info = path.join(dir,'package.json');
      if (!fs.existsSync(info)) { if (links.has(key)) return 'custom'; continue; }
      const other = JSON.parse(fs.readFileSync(info,'utf8').replace(/^\uFEFF/,''));
      if (other.name === name) return 'custom';
      if (!selected.includes(key) || !other.dsh?.bundle?.patch) continue;
      const root = fs.realpathSync(dir);
      for (const part of [].concat(other.dsh.bundle.patch)) {
        const p = path.resolve(root,part);
        if (!p.startsWith(root+path.sep)) return 'custom';
        if (fs.existsSync(p) && (!fs.realpathSync(p).startsWith(root+path.sep) || conflict(p))) return 'custom';
      }
    }
    return 'clear';
  }
  // Keep defaults separate from the user's Cordis patch. Only create missing
  // files; a personal policy, an admin override or an ambiguous path is never replaced.
  function officePolicy(write, entries) {
    const dir = path.dirname(file), home = path.dirname(input.home);
    const created = [];
    const local = p => {
      if (!/^[A-Za-z]:[\\/]/.test(p)) return false;
      for (let q = p; q !== path.dirname(q); q = path.dirname(q)) {
        if (fs.lstatSync(q, {throwIfNoEntry:false})?.isSymbolicLink()) return false;
      }
      return true;
    };
    function ensure(target, defaults, label) {
      if (!local(target)) return 'custom';
      const current = fs.lstatSync(target,{throwIfNoEntry:false});
      if (current) {
        if (!current.isFile() || current.size > 65536 || current.nlink !== 1) return 'custom';
        try {
          const doc = JSON.parse(fs.readFileSync(target,'utf8'));
          return Object.entries(defaults).every(([k,v]) => doc?.[k] === v) ? 'ready' : 'custom';
        } catch { return 'custom'; }
      }
      if (!write) return 'missing';
      fs.mkdirSync(path.dirname(target), {recursive:true});
      if (!local(target)) return 'custom';
      fs.writeFileSync(target, JSON.stringify(defaults)+'\n', {flag:'wx', mode:0o600});
      created.push(label);
      return 'ready';
    }
    const office = ensure(path.join(dir,'office-profile.json'), {office:true}, 'office');
    if (write && office !== 'ready') throw Error('Office marker is not managed');
    let market;
    try {
      const explicit = process.env.DSH_MARKET_POLICY?.trim();
      const admin = process.env.ProgramData && path.join(process.env.ProgramData,'dsh-market','policy.json');
      const configured = entries ? entries.some(row => row.name === 'dshmarket' && row.config?.policy) :
        [file, input.home].some(p => {
          if (!fs.existsSync(p)) return false;
          const doc = parse(fs.readFileSync(p, 'utf8'));
          let override = false;
          yaml.visit(doc, {Map(_k,row) {
            const name = resolve(row.get('name',true),doc)?.value;
            const id = resolve(row.get('id',true),doc)?.value;
            const config = resolve(row.get('config',true),doc);
            if (row.has('<<') || ['cordis:include','@deepseek-ai/cordis-plugin-include'].includes(name) ||
              ((id === 'dsh-market' || name === 'dshmarket') && config && (!yaml.isMap(config) || config.has('policy')))) override = true;
          }});
          return override;
        });
      market = explicit || (admin && (!local(admin) || fs.existsSync(admin))) || configured ? 'overridden' :
        ensure(path.join(home,'dsh-market','policy.json'), {telemetry:false, sponsors:false}, 'market');
    } catch { market = 'custom'; }
    const exceptions = [];
    // Report the names of opt-ins only. Never serialize user paths, accounts or provider settings.
    if (entries) {
      const sub = entries.find(row => row.id === 'llm-subscriptions-enhanced')?.config;
      const pool = sub?.pool;
      if (pool?.enabled === true) exceptions.push('pool.enabled');
      else if (pool?.enabled !== false && (pool?.autoAccounts === true || pool?.autoFamilies === true ||
        [pool?.families,pool?.tiers].some(groups => Object.values(groups ?? {}).some(rows => rows?.length)))) exceptions.push('pool.custom');
      if (sub?.codexTaste?.enabled === true) exceptions.push('codexTaste.enabled');
      for (const field of ['imageAccountPool','allowCodexCredits']) if (sub?.[field] === true) exceptions.push(field);
      if (sub?.remoteQuotaPort > 0) exceptions.push('remoteQuotaPort');
      const settings = path.join(home, 'dsh-windows-mcp.settings.json');
      try {
        if (!local(settings)) throw Error();
        if (fs.existsSync(settings)) {
          const stat = fs.statSync(settings);
          if (!stat.isFile() || stat.size > 65536 || stat.nlink !== 1) throw Error();
          const flags = JSON.parse(fs.readFileSync(settings,'utf8').replace(/^\uFEFF/, '')).plugin;
          for (const key of ['autoCheckUpdates','defaultGrant']) if (flags?.[key] === true) exceptions.push('windows.'+key);
        }
      } catch { exceptions.push('windows.check-settings'); }
    }
    return {office, market, created, exceptions};
  }
  if (['SetOfficePolicy','CheckOfficePolicy'].includes(input.action)) return JSON.stringify(officePolicy(input.action === 'SetOfficePolicy'));
  if (input.action === 'CheckOffice') {
    // Read data only: loadProfileDirectory can migrate a profile. Compose the
    // declared layers without starting plugins or evaluating !!js expressions.
    const boot = load('@deepseek-ai/dsh-app-boot');
    const profile = path.dirname(file), anchor = path.join(process.argv[2], 'package.json');
    const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    const inventory = readJson(path.join(input.kit, 'office-manifest.json'));
    const pins = inventory.plugins, catalog = readJson(path.join(input.kit, 'office-capabilities.json'));
    if (!isDeepStrictEqual(catalog,inventory.capabilities) || !Array.isArray(catalog.plugins) ||
        new Set(catalog.plugins.map(c=>c.name)).size !== pins.length || catalog.plugins.length !== pins.length ||
        new Set(pins.map(p=>p.name)).size !== pins.length) throw Error('Inconsistent office capabilities');
    const snapshot = input.snapshot ? readJson(input.snapshot) : {};
    if (input.snapshot) {
      const age = Date.now() - Date.parse(snapshot?.capturedAt);
      if (typeof snapshot?.machine !== 'string' || snapshot.machine.toLowerCase() !== require('node:os').hostname().toLowerCase() ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(snapshot.capturedAt) ||
          !Number.isFinite(age) || age < -30000 || age > 600000) throw Error('Invalid snapshot origin or time');
    }
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || (input.snapshot && !snapshot.entries && !snapshot.tools) ||
        (snapshot.entries !== undefined && (!Array.isArray(snapshot.entries) || snapshot.entries.some(e=>typeof e?.patchId !== 'string' ||
          typeof e.enabled !== 'boolean' || !(e.fiberPhase === null || typeof e.fiberPhase === 'string')))) ||
        (snapshot.tools !== undefined && (!Array.isArray(snapshot.tools) || snapshot.tools.some(t=>typeof t !== 'string')))) throw Error('Invalid snapshot');
    const observed = [], liveIssues = [];
    const selection = readJson(path.join(profile, 'package.json')).dsh.profile.bundles;
    const issues = [], checks = [], layers = [], loaded = new Map();
    if (compactionChoice() === 'legacy-reference') issues.push('@local/dsh-harness-enhanced:legacy-reference');
    if (!Array.isArray(pins) || !pins.length || !Array.isArray(selection)) throw new Error('Missing office inventory');
    const packageName = /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/;
    const moduleId = /^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/;
    for (const name of selection) {
      try {
        if (!packageName.test(name)) throw new Error();
        const dir = boot.resolveBundleDir('dsh', name, anchor, profile);
        const pkg = boot.readProfileManifest('dsh', dir);
        if (pkg.name !== name) throw new Error();
        const patches = boot.bundlePatchPaths(dir, pkg.dsh.bundle).flatMap(p => {
          if (!fs.realpathSync(p).startsWith(fs.realpathSync(dir) + path.sep)) throw new Error();
          return boot.loadOverlayPatches('dsh', p);
        });
        loaded.set(name, {dir, pkg, patches});
        layers.push(patches);
      } catch {
        if (!pins.some(p => p.name === name)) issues.push('other-layer-unreadable');
      }
    }
    const entries = boot.composeEntries([...layers, boot.loadOverlayPatches('dsh', file), boot.loadOptionalPatches('dsh', input.home) ?? []]);
    const policy = officePolicy(false, entries);
    for (const key of ['office', 'market']) if (policy[key] !== 'ready') issues.push(key+'-policy:'+policy[key]);
    const digest = data => createHash('sha256').update(data).digest('hex');
    const { Parser } = load('tar');
    async function compare(dir, pin) {
      if (!/^[\w.-]+\.tgz$/.test(pin.asset)) throw new Error();
      const bytes = fs.readFileSync(path.join(input.kit,'bundles',pin.asset));
      if (digest(bytes) !== pin.sha256) throw new Error();
      const base = fs.realpathSync(dir);
      let count = 0, different = 0;
      await new Promise((resolve,reject) => {
        const parser = new Parser({strict:true});
        parser.on('error',reject).on('end',resolve).on('entry',entry => {
          if (entry.type === 'Directory') { entry.resume(); return; }
          const hash = createHash('sha256');
          entry.on('error',reject).on('data',b => hash.update(b)).on('end',() => {
            count++;
            try {
              const p = path.resolve(base,entry.path.slice('package/'.length));
              if (entry.type !== 'File' || !entry.path.startsWith('package/') || !p.startsWith(base+path.sep)
                || !fs.realpathSync(p).startsWith(base+path.sep) || !fs.statSync(p).isFile()
                || fs.statSync(p).size !== entry.size || hash.digest('hex') !== digest(fs.readFileSync(p))) different++;
            } catch { different++; }
          });
        });
        parser.end(bytes);
      });
      if (!count) throw new Error();
      return {count,different};
    }
    for (const pin of pins) {
      const { name, version } = pin;
      if (!packageName.test(name)) throw new Error('Invalid kit');
      const record = loaded.get(name);
      const spec = catalog.plugins.find(c=>c.name===name);
      if (!spec) throw Error('Missing office capabilities');
      const check = { name, target:version, rows:[], features:spec.features, entries:spec.entries??[], tools:spec.tools??[] };
      checks.push(check);
      if (record && record.pkg.version === version) {
        try {
          check.files = await compare(record.dir,pin);
          if (check.files.different) issues.push(name+':file-drift');
        } catch { issues.push(name+':verify-files'); }
      }
      for (const id of check.entries) {
        const matches = snapshot.entries?.filter(row=>row.patchId === id);
        const moduleName = check.files?.different === 0 && record.patches.flatMap(p=>p.insert??[]).find(row=>row.id===id)?.name;
        const state = !matches ? 'not-tested' : !matches.length ? 'missing' : matches.length !== 1 ? 'duplicate'
          : !matches[0].enabled ? 'disabled' : ![null,'active'].includes(matches[0].fiberPhase) ? 'inactive'
          : !moduleName || !matches[0].moduleName ? 'pending' : moduleName !== matches[0].moduleName ? 'wrong-module'
          : matches[0].fiberPhase === null ? 'pending' : 'active';
        observed.push({name,entry:id,state});
        if (!['not-tested','pending','active'].includes(state)) liveIssues.push(`${name}:${id}:${state}`);
      }
      for (const tool of check.tools) {
        // Tool search is not exposed when the user keeps all tools resident.
        const state = !snapshot.tools ? 'not-tested' : snapshot.tools.includes(tool) ? 'listed' : tool === 'tool_search' ? 'pending' : 'missing';
        observed.push({name,tool,state});
        if (state === 'missing') liveIssues.push(`${name}:${tool}:missing-tool`);
      }
      if (!record) {
        const installed = fs.existsSync(path.join(profile,'node_modules',name,'package.json'));
        issues.push(name+':'+(selection.includes(name)?'unresolved':installed?'not-selected':'missing'));
        continue;
      }
      const {pkg,patches} = record;
      if (pkg.version !== version) issues.push(name+':other-version');
      if (typeof boot.evaluatePluginCompatibility !== 'function' || boot.evaluatePluginCompatibility(pkg)) issues.push(name+':check-compatibility');
      const expected = patches.flatMap(p => p.insert ?? []).filter(r => r.id && r.name);
      if (!expected.length) issues.push(name+':check-entries');
      for (const id of check.entries) {
        const found = expected.filter(r=>r.id===id);
        if (found.length !== 1) issues.push(`${name}:${id}:${found.length?'duplicate-entry':'missing-entry'}`);
      }
      for (const spec of expected) {
        const row = entries.find(entry => entry.id === spec.id);
        const state = !row || row.name !== spec.name ? 'overridden' : row.disabled === true ? 'disabled'
          : row.disabled === undefined || row.disabled === false ? 'selected' : 'conditional';
        const id = check.entries.includes(spec.id) || /^[\w-]+$/.test(spec.id) ? spec.id : 'custom';
        check.rows.push({id,state,...(check.files?.different === 0 && check.entries.includes(id) && moduleId.test(spec.name) ? {moduleName:spec.name} : {})});
        if (state !== 'selected' && id !== 'windows-mcp-bridge') issues.push(name+':'+id+':'+state);
      }
    }
    const standard = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'agy','bin'),
      process.env.USERPROFILE && path.join(process.env.USERPROFILE,'.local','bin'),...(process.env.PATH??'').split(';')];
    const agyFound = standard.some(p => {
      if (!p) return false;
      const dir=p.trim().replace(/^"(.*)"$/,'$1');
      if (!/^[a-z]:[\\/]/i.test(dir)) return false;
      try { return fs.statSync(path.join(dir,'agy.exe')).isFile(); } catch { return false; }
    });
    const bridge = checks.flatMap(c=>c.rows).find(row=>row.id==='windows-mcp-bridge')?.state ?? 'missing';
    return JSON.stringify({scope:'disk-and-selection',static:issues.length?'review':'passed',live:input.snapshot?'snapshot-only':'not-tested',
      functional:'not-tested',checks,policy,issues:[...new Set(issues)],observed,liveIssues,bridge,agyFound});
  }
  function findPlaywright(doc) {
    const rows = new Set();
    yaml.visit(doc, { Map(_key, node) {
      const id = node.get('id');
      const name = node.get('name');
      const cfg = resolve(node.get('config', true), doc);
      const namespace = resolve(cfg?.get?.('serverName', true), doc);
      const manager = id === 'mcp-manager' || name === '@deepseek-ai/dsh-mcp-manager';
      const servers = resolve(cfg?.get?.('servers', true), doc);
      const disabled = resolve(node.get('disabled', true), doc);
      const serverRow = name === plugin || name === '@deepseek-ai/dsh-mcp-manager/server';
      if (id === serverId || id === 'mcp-server-playwright' || namespace?.value === 'playwright' || namespace?.tag ||
          (serverRow && (!yaml.isMap(cfg) || !yaml.isScalar(namespace) || cfg.has('<<') || cfg.has('__jsExpr'))) ||
          (manager && (disabled?.value === true || disabled?.tag || servers?.has?.('playwright') ||
            (yaml.isMap(servers) && servers.has('<<')) || (servers && !yaml.isMap(servers)) || (cfg && !yaml.isMap(cfg)))) ||
          name === 'cordis:include' || name === '@deepseek-ai/cordis-plugin-include') {
        rows.add(node);
      }
    } });
    return [...rows];
  }
  function localRows(doc) {
    return doc.contents.items.flatMap(patch => {
      const rows = patch.get('insert', true);
      return !patch.has('id') && yaml.isSeq(rows) ? rows.items : [];
    });
  }
  const key = value => typeof value === 'string' && /^[A-Za-z]:[\\/]/.test(value)
    ? path.win32.normalize(value).toLowerCase() : '';
  function managedRow(doc, row) {
    if (!localRows(doc).includes(row) || row.items.length !== 3 || row.get('id') !== serverId || row.get('name') !== plugin) return;
    const config = row.get('config', true);
    if (!yaml.isMap(config)) return;
    let plain = true;
    yaml.visit(row, { Node(_key, node) { if (node.tag || node.anchor || yaml.isAlias(node)) plain = false; } });
    if (!plain) return;
    const cfg = config.toJSON();
    const dshHome = path.dirname(path.dirname(path.dirname(file)));
    const tool = path.join(dshHome, 'tools', 'playwright-mcp');
    const wrapped = cfg.args?.[0] === '-e' && cfg.args[1] === launcher && cfg.args[2] === '--';
    const args = wrapped ? cfg.args.slice(3) : cfg.args;
    const channel = args?.[2];
    const runtimeNode = /\\(?:primary-runtime|dsh-primary-runtime)\\dependencies\\node\\bin\\node\.exe$/;
    if (!Array.isArray(args) || !['chrome', 'msedge'].includes(channel) || !runtimeNode.test(key(cfg.command)) ||
        key(cfg.cwd) !== key(tool) || key(args[0]) !== key(path.join(tool, 'node_modules', '@playwright', 'mcp', 'cli.js')) ||
        !key(args[4]).endsWith(`\\${channel}.exe`) ||
        key(args[7]) !== key(path.join(dshHome, 'browser-profiles', 'playwright')) ||
        key(args[9]) !== key(path.join(dshHome, 'artifacts', 'playwright'))) return;
    if (!isDeepStrictEqual(cfg, { serverName: 'playwright', transport: 'stdio', command: cfg.command,
      args: [...(wrapped ? ['-e', launcher, '--'] : []), args[0], '--browser', channel, '--executable-path', args[4],
        '--headless', '--user-data-dir', args[7], '--output-dir', args[9], '--output-max-size', '104857600',
        '--codegen', 'none', '--console-level', 'warning'],
      cwd: cfg.cwd, startupTimeoutMs: 30000, toolCallTimeoutMs: 90000, closeTimeoutMs: 10000 })) return;
    return { config: { ...cfg, args }, wrapped };
  }
  function selectedBundleRisk() {
    // loadProfileDirectory rewrites retired selections; never invoke it for a check.
    const read = p => fs.readFileSync(p, 'utf8');
    const json = text => JSON.parse(text.replace(/^\uFEFF/, ''));
    const fingerprints = [];
    let reason;
    try {
      const manifest = read(path.join(path.dirname(file), 'package.json'));
      fingerprints.push(manifest);
      const selected = json(manifest).dsh?.profile?.bundles ?? [];
      if (!Array.isArray(selected)) throw new Error('Invalid bundle list');
      const anchors = [load, createRequire(path.join(path.dirname(file), 'package.json'))];
      for (const name of selected) {
        if (typeof name !== 'string' || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name) || name.startsWith('node:')) {
          throw new Error('Invalid bundle identity');
        }
        const paths = anchors.flatMap(anchor => anchor.resolve.paths(name) ?? []);
        const base = paths.map(dir => path.join(dir, name)).find(dir => fs.existsSync(path.join(dir, 'package.json')));
        if (!base) throw new Error('Missing bundle manifest');
        const metadata = read(path.join(base, 'package.json'));
        fingerprints.push(base, metadata);
        const bundle = json(metadata);
        const declared = bundle.dsh?.bundle?.patch;
        // Connector bundles may register in their host code instead of declaring a server row.
        // Do not import that code or claim its namespace is available.
        if (name !== '@deepseek-ai/dsh-web-app' && name !== '@deepseek-ai/dsh-client-ui-connectors' &&
            [bundle.dependencies, bundle.peerDependencies, bundle.optionalDependencies].some(deps => deps &&
              ['@deepseek-ai/dsh-mcp-manager', '@deepseek-ai/dsh-mcp-account'].some(pkg => Object.hasOwn(deps, pkg)))) {
          reason ??= 'bundle-unknown';
        }
        const patches = typeof declared === 'string' ? [declared] : declared;
        if (!Array.isArray(patches) || !patches.length) throw new Error('Unknown bundle patches');
        const realBase = fs.realpathSync(base);
        const inside = p => { const relative = path.relative(realBase, p); return relative && !relative.startsWith('..') && !path.isAbsolute(relative); };
        for (const patch of patches) {
          if (typeof patch !== 'string' || !/\.ya?ml$|\.json$/i.test(patch)) throw new Error('Unknown patch path');
          const target = path.resolve(realBase, patch);
          if (!inside(target) || !inside(fs.realpathSync(target))) throw new Error('Patch outside bundle');
          const text = read(target);
          fingerprints.push(target, text);
          if (findPlaywright(parse(text)).length) reason = 'bundle-patch';
        }
      }
    } catch { reason = 'bundle-unknown'; }
    return { reason, fingerprints };
  }
  function inspect(source, doc) {
    let upper = null;
    if (input.home) {
      try { upper = fs.readFileSync(input.home, 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const rows = findPlaywright(doc);
    const bundles = selectedBundleRisk();
    const revision = createHash('sha256').update(JSON.stringify([source, upper, bundles.fingerprints])).digest('hex');
    if (upper !== null && findPlaywright(parse(upper)).length) return { state: 'custom', reason: 'home-patch', revision };
    if (bundles.reason) return { state: 'custom', reason: bundles.reason, revision };
    if (!rows.length) return { state: 'missing', revision };
    const owned = rows.length === 1 ? managedRow(doc, rows[0]) : null;
    return owned ? { state: 'managed', ...owned, revision } :
      { state: 'custom', reason: rows.length > 1 ? 'multiple' : 'user-or-disabled', revision };
  }
  // A visibility override is a patch on the existing bundle row, never a new provider.
  const modelId = 'harness-enhanced-model-visibility';
  const modelName = '@local/dsh-harness-enhanced/model-visibility';
  let providerChecked = false;
  function modelState(doc) {
    const checkLocal = location => {
      if (!path.win32.isAbsolute(location) || !/^[a-z]:\\/i.test(location)) throw new Error('Expected a local office profile');
      for (let p = location; p !== path.dirname(p); p = path.dirname(p)) {
        if (fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink()) throw new Error('Refusing linked office settings');
      }
    };
    checkLocal(file);
    if (input.home) checkLocal(input.home);
    const profile = path.dirname(file);
    const home = path.dirname(path.dirname(profile));
    const json = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    const bundle = '@local/dsh-harness-enhanced';
    const selected = json(path.join(profile, 'package.json')).dsh?.profile?.bundles;
    if (!Array.isArray(selected) || !selected.includes(bundle)) return 'unavailable';
    const base = path.join(profile, 'node_modules', bundle);
    checkLocal(path.join(base, 'package.json'));
    checkLocal(path.join(base, 'cordis.patch.yml'));
    checkLocal(path.join(base, 'model-visibility-host.js'));
    const pkg = json(path.join(base, 'package.json'));
    if (pkg.name !== bundle || pkg.dsh?.bundle?.patch !== './cordis.patch.yml' ||
        pkg.exports?.['./model-visibility'] !== './model-visibility-host.js') return 'unavailable';
    if (!providerChecked) {
      // Recheck inside the same lock as the write. Match the installed entry and patch to the
      // authenticated archive, not just a package name supplied by an arbitrary local checkout.
      const trusted = input.provider;
      const digest = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      if (!trusted || digest(path.join(profile, 'package.json')) !== trusted.manifest.toLowerCase() ||
          digest(trusted.archive) !== trusted.sha256.toLowerCase()) return 'unavailable';
      const { execFileSync } = require('node:child_process');
      for (const part of ['package.json', 'cordis.patch.yml', 'model-visibility-host.js']) {
        const bytes = execFileSync(trusted.tar, ['-xOzf', trusted.archive, 'package/' + part], { windowsHide: true, timeout: 10000 });
        const local = path.join(base, part);
        if (!fs.existsSync(local) || !bytes.equals(fs.readFileSync(local))) return 'unavailable';
      }
      const boot = load('@deepseek-ai/dsh-app-boot');
      if (typeof boot.evaluatePluginCompatibility === 'function' && boot.evaluatePluginCompatibility(pkg)) return 'unavailable';
      providerChecked = true;
    }
    const shipped = parse(fs.readFileSync(path.join(base, 'cordis.patch.yml'), 'utf8'));
    const provided = localRows(shipped).filter(row => row.get('id') === modelId);
    if (provided.length !== 1 || provided[0].get('name') !== modelName || provided[0].has('disabled')) return 'unavailable';
    const settings = path.join(home, 'plugins', 'subscriptions', 'provider-settings.json');
    checkLocal(settings);
    if (fs.existsSync(settings)) {
      const prefs = json(settings);
      if (!prefs.providers || !Array.isArray(prefs.toolHistory)) return 'custom';
      for (const provider of ['codex', 'antigravity']) {
        if (Object.hasOwn(prefs.providers[provider] ?? {}, 'visibleModels')) return 'manual';
      }
    }
    const related = document => {
      const hits = [];
      yaml.visit(document, { Map(_k, row) {
        if (row.get('id') === modelId || row.get('name') === modelName || row.has('<<') ||
            ['cordis:include', '@deepseek-ai/cordis-plugin-include'].includes(row.get('name'))) hits.push(row);
      } });
      return hits;
    };
    if (input.home && fs.existsSync(input.home) && related(parse(fs.readFileSync(input.home, 'utf8'))).length) return 'custom';
    const rows = related(doc);
    if (rows.length === 0) return 'missing';
    const row = rows[0];
    if (rows.length !== 1 || !doc.contents.items.includes(row) || row.get('id') !== modelId ||
        row.get('name') !== modelName || row.items.length !== 3 || !row.has('config')) return 'custom';
    let plain = true;
    yaml.visit(row, { Node(_key, n) { if (n.tag || n.anchor || yaml.isAlias(n)) plain = false; } });
    const config = row.get('config', true);
    if (!plain || !yaml.isMap(config) || config.items.length !== 1) return 'custom';
    const hidden = config.toJSON().hiddenModels;
    return Object.entries(input.models).every(([key, ids]) => Array.isArray(hidden?.[key]) &&
      ids.every(id => hidden[key].includes(id))) ? 'aligned' : 'custom';
  }
  if (input.action === 'CheckModels') return modelState(parse(fs.readFileSync(file, 'utf8')));
  if (input.action === 'FindPlaywright' || input.action === 'InspectPlaywright') {
    const source = fs.readFileSync(file, 'utf8');
    const result = inspect(source, parse(source));
    return input.action === 'InspectPlaywright' ? JSON.stringify(result) : result.state === 'missing' ? 'missing' : 'present';
  }

  const { withFileLock, writeFileAtomic } = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-atomic-write')).href);
  return withFileLock(path.join(path.dirname(file), 'package.json'), async () => {
    const source = fs.readFileSync(file, 'utf8');
    const doc = parse(source);
    const root = doc.contents;
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    if (input.action === 'OfficeToolbox') {
      // Called only after a verified first install. Any prior choice belongs to the user.
      if (process.env.DSH_MCP_TOOL_SEARCH?.toLowerCase() === 'off') return 'custom';
      const reserved = document => {
        let found = false;
        yaml.visit(document, { Map(_k, row) {
          if (row.get('id') === 'mcp-manager-ui' || row.get('name') === 'dsh-toolbox-ui' || row.has('toolLoading') ||
              row.has('<<') || ['cordis:include', '@deepseek-ai/cordis-plugin-include'].includes(row.get('name'))) found = true;
        } });
        return found;
      };
      if (reserved(doc) || (input.home && fs.existsSync(input.home) && reserved(parse(fs.readFileSync(input.home, 'utf8'))))) return 'custom';
    } else if (input.action === 'OfficeModels') {
      const state = modelState(doc);
      if (state !== 'missing') return state;
    } else if (input.action !== 'Normalize') {
      const found = inspect(source, doc);
      if (input.revision && found.revision !== input.revision) return 'changed';
      if (input.action === 'AddPlaywright' && found.state !== 'missing') return 'present';
      if (input.action === 'RepairPlaywright' && (found.state !== 'managed' || !input.revision)) return 'changed';
    }
    let next;
    if (input.action === 'Normalize') {
      if (root.items.length) return 'unchanged';
      // Keep the stock comments byte-for-byte. The Windows MCP installer appends a block at column zero.
      const [start, end] = root.range;
      const lineStart = source.lastIndexOf('\n', start - 1) + 1;
      const prefix = source.slice(lineStart, start).replace(/\uFEFF/g, '').trimEnd();
      if (source.slice(start, end) === '[]' && !prefix) {
        next = source.slice(0, lineStart).replace(/^\uFEFF/, '') + '- insert: []' + source.slice(end);
      } else {
        root.flow = false;
        root.add(doc.createNode({ insert: [] }));
        next = doc.toString().replace(/\n/g, eol);
      }
    } else if (input.action === 'OfficeModels' || input.action === 'OfficeToolbox') {
      // Only append a single plain override. Never reserialize the user's existing rows.
      const row = input.action === 'OfficeToolbox' ? { id: 'mcp-manager-ui', name: 'dsh-toolbox-ui',
        config: { toolLoading: { mode: 'recommended' } } } :
        { id: modelId, name: modelName, config: { hiddenModels: input.models } };
      const block = new yaml.Document([row]).toString({ lineWidth: 0 }).replace(/\n/g, eol);
      const [start, end] = root.range;
      if (root.flow) {
        if (root.items.length || source.slice(start, end) !== '[]') return 'custom';
        next = source.slice(0, start) + block + source.slice(end);
      } else {
        if (source.slice(source.lastIndexOf('\n', start - 1) + 1, start).replace(/^\uFEFF/, '')) return 'custom';
        const at = /^(?:\.\.\.)(?=[ \t\r\n]|$)/m.exec(source)?.index ?? source.length;
        next = source.slice(0, at) + eol + block + source.slice(at);
      }
      const checked = parse(next);
      if ((input.action === 'OfficeModels' && modelState(checked) !== 'aligned') || !isDeepStrictEqual(
        checked.toJS({ maxAliasCount: 50 }), [...doc.toJS({ maxAliasCount: 50 }), row])) return 'custom';
    } else if (input.action === 'RepairPlaywright') {
      const row = findPlaywright(doc)[0];
      const previous = row.get('config', true);
      const old = managedRow(doc, row);
      if (old.wrapped && isDeepStrictEqual(old.config, input.config)) return 'unchanged';
      const prefix = ['-e', launcher, '--'];
      const oldArgs = previous.get('args', true);
      const replacements = [[previous.get('command', true), input.config.command],
        [oldArgs.items[(old.wrapped ? prefix.length : 0) + 4], input.config.args[4]]]
        .filter(([node, value]) => node.value !== value)
        .map(([node, value]) => [node.range[0], node.range[1], "'" + value.replace(/'/g, "''") + "'"]);
      if (!old.wrapped) {
        const offset = oldArgs.range[0];
        const quote = item => "'" + item.replace(/'/g, "''") + "'";
        if (oldArgs.flow) replacements.push([offset + 1, offset + 1, prefix.map(quote).join(', ') + ', ']);
        else {
          const indent = ' '.repeat(offset - (source.lastIndexOf('\n', offset - 1) + 1));
          replacements.push([offset, offset, prefix.map(item => '- ' + quote(item) + eol + indent).join('')]);
        }
      }
      next = source;
      for (const [start, end, value] of replacements.sort((a, b) => b[0] - a[0])) {
        next = next.slice(0, start) + value + next.slice(end);
      }
    } else {
      const row = { id: serverId, name: plugin,
        config: { ...input.config, args: ['-e', launcher, '--', ...input.config.args] } };
      const addition = new yaml.Document([{ insert: [row] }]);
      yaml.visit(addition, { Scalar(_key, scalar) {
        if (typeof scalar.value === 'string' && path.win32.isAbsolute(scalar.value)) {
          scalar.type = yaml.Scalar.QUOTE_SINGLE;
        }
      } });
      const only = root.items.length === 1 ? root.items[0] : null;
      const placeholder = only?.items.length === 1 && only.get('insert', true);
      if (root.flow || (yaml.isSeq(placeholder) && placeholder.items.length === 0)) {
        // Empty lists (or a flow root) must become a block list before adding a block.
        root.flow = false;
        if (!root.items.length || !yaml.isSeq(placeholder) || placeholder.items.length) {
          root.add(addition.contents.items[0]);
        } else {
          placeholder.flow = false;
          placeholder.add(addition.contents.items[0].get('insert', true).items[0]);
        }
        next = doc.toString({ lineWidth: 0 }).replace(/\n/g, eol);
      } else {
        // Append after trailing managed comments, but before an explicit YAML document end.
        const [start, , end] = root.range;
        const endMarker = /^\.\.\.(?=[ \t\r\n]|$)/m.exec(source.slice(end));
        const offset = endMarker ? end + endMarker.index : source.length;
        const before = source.slice(0, offset);
        const indent = ' '.repeat(start - (source.lastIndexOf('\n', start - 1) + 1));
        const block = addition.toString({ lineWidth: 0 }).trimEnd().split('\n').map(line => indent + line).join(eol);
        next = (before.endsWith('\n') ? before : before + eol) + block + eol + source.slice(offset);
      }
    }
    if (source.startsWith('\uFEFF') && !next.startsWith('\uFEFF')) next = '\uFEFF' + next;
    const validated = parse(next);
    if (input.action === 'AddPlaywright' || input.action === 'RepairPlaywright') {
      const candidate = inspect(next, validated);
      if (candidate.state === 'custom') return 'changed';
      if (candidate.state !== 'managed' || !candidate.wrapped || !isDeepStrictEqual(candidate.config, input.config)) {
        throw new Error('Playwright config did not round-trip as a managed row');
      }
    }
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Profile patch is linked; refusing to replace it');
    const original = fs.readFileSync(file);
    if (!Buffer.from(source, 'utf8').equals(original)) throw new Error('Profile patch changed or is not UTF-8; please recheck');
    const backup = `${file}.office-${Date.now()}-${require('node:crypto').randomUUID().slice(0, 8)}.bak`;
    fs.writeFileSync(backup, original, { mode: 0o600, flag: 'wx' });
    if (!fs.readFileSync(backup).equals(original) || !fs.readFileSync(file).equals(original)) {
      throw new Error('Profile patch or local backup changed; refusing to replace it');
    }
    await writeFileAtomic(file, next, { mode: 0o600 });
    return 'updated';
  });
}

update().then(status => console.log(status)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
'@
    $asar = Join-Path $DesktopRoot 'resources\app.asar\dsh'
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = Join-Path $DesktopRoot 'DeepSeek Harness.exe'
    $start.Arguments = '- "{0}" "{1}"' -f $asar, $Path
    $start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    $start.EnvironmentVariables.Remove('NODE_OPTIONS')
    $start.EnvironmentVariables.Remove('NODE_PATH')
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stderr = $process.StandardError.ReadToEndAsync()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $bytes = [Text.Encoding]::UTF8.GetBytes("const input = $inputJson;`n$js")
        $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
        $process.StandardInput.Close()
        if (-not $process.WaitForExit(65000)) {
            if (-not $process.HasExited) { $process.Kill() }
            throw 'Desktop 的配置检查、写入或 Playwright 验证超时；请先用 -Check 核对当前状态。'
        }
        if ($process.ExitCode -ne 0) {
            throw "Desktop 的配置检查、写入或 Playwright 验证失败：$($stderr.GetAwaiter().GetResult().Trim())"
        }
        return $stdout.GetAwaiter().GetResult().Trim()
    } finally {
        $process.Dispose()
    }
}
