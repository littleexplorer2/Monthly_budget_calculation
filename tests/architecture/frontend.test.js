'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const manifest = require('./frontend-manifest.js');

const root = path.resolve(__dirname, '..', '..');
const webRoot = path.join(root, 'web');
const html = fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)]
  .map((match) => new URL(match[1], 'http://127.0.0.1/').pathname);

test('every frontend module has one folder entry and is loaded once before composition', () => {
  const expected = Object.values(manifest).map((directory) => `/${directory}/index.js`);
  const actual = fs.readdirSync(webRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(webRoot, entry.name, 'index.js')))
    .map((entry) => `/${entry.name}/index.js`);
  assert.deepEqual(actual.sort(), [...expected].sort(), 'Register new modules in the architecture manifest');
  assert.equal(scripts.filter((script) => script === '/js/app.js').length, 1);
  for (const entry of expected) {
    assert.ok(fs.statSync(path.join(webRoot, entry)).isFile(), entry);
    assert.equal(scripts.filter((script) => script === entry).length, 1, `Load ${entry} exactly once`);
    assert.ok(scripts.indexOf(entry) < scripts.indexOf('/js/app.js'), `Register ${entry} before assembly`);
  }
  assert.deepEqual(fs.readdirSync(path.join(webRoot, 'js')).filter((name) => name.endsWith('.js')), ['app.js'],
    'The js directory should contain only the assembly script');
});

test('module dependencies are explicit, complete, and passed through public service objects', () => {
  // Only register factories. No DOM, network, persistence or create() call occurs.
  const registry = Object.create(null);
  const context = vm.createContext({ window: { BudgetModules: registry } });
  for (const [name, directory] of Object.entries(manifest)) {
    const filename = path.join(webRoot, directory, 'index.js');
    const source = fs.readFileSync(filename, 'utf8');
    const previous = new Set(Object.keys(registry));
    new vm.Script(source, { filename }).runInContext(context, { timeout: 1000 });
    assert.deepEqual(Object.keys(registry).filter((key) => !previous.has(key)), [name],
      `${directory} should register only its own public module`);
    const descriptor = registry[name];
    assert.equal(typeof descriptor.create, 'function');
    assert.ok(Array.isArray(descriptor.dependencies));
    const dependencies = Array.from(descriptor.dependencies);
    assert.equal(new Set(dependencies).size, dependencies.length, `${name} declares a duplicate dependency`);
    for (const dependency of dependencies) {
      assert.ok(Object.hasOwn(manifest, dependency), `${name} references unregistered module ${dependency}`);
      assert.notEqual(dependency, name, `${name} should not declare itself as a dependency`);
    }

    const signature = /^create\s*\(\s*\{([^}]*)\}/.exec(descriptor.create.toString());
    assert.ok(signature, `${name} must destructure its injected dependencies`);
    const injected = signature[1].split(',').map((part) => part.trim()).filter(Boolean)
      .map((part) => part.split(':')[0].trim());
    assert.deepEqual([...injected].sort(), [...dependencies].sort(), `${name} declares dependencies that differ from its factory parameters`);

    // All cross-module calls go through those injected objects. registry is only
    // for registration; deferred UI callbacks may form explicitly declared cycles
    // after app.js has assembled all public service objects.
    const registryAccess = [...source.matchAll(/\bregistry\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[)/g)];
    assert.equal(registryAccess.length, 1, `${name} must access the registry only to register itself`);
    assert.equal(registryAccess[0][1], name);
    const globalRegistry = /\(window\.BudgetModules \|\| \(window\.BudgetModules = Object\.create\(null\)\)\)/;
    assert.ok(globalRegistry.test(source), `${name} is missing the shared registration entry point`);
    assert.doesNotMatch(source.replace(globalRegistry, ''), /\b(?:window|globalThis)\s*\.\s*Budget(?:Modules|App)\b/,
      `${name} must receive module and app dependencies through injection`);
  }
  assert.deepEqual(Object.keys(registry).sort(), Object.keys(manifest).sort());
});
