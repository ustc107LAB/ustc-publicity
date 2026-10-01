import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import generateModule from '@babel/generator';
import * as t from '@babel/types';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, relative, dirname } from 'node:path';

const traverse = traverseModule.default || traverseModule;
const generate = generateModule.default || generateModule;
const roots = new Set([
  'get',
  'all',
  'run',
  'transaction',
  'record',
  'afterCommit',
  'beforeWrite',
  'write',
  'request',
  'receive',
  'image',
]);
const databaseObjects = new Set(['database', 'db']);
const arrays = new Set(['map', 'flatMap', 'forEach', 'filter', 'find', 'some', 'every', 'reduce']);
const nameOf = (path) =>
  path.node.id?.name ||
  (path.parentPath.isVariableDeclarator() ? path.parentPath.node.id.name : null) ||
  (path.parentPath.isObjectProperty() ? path.parentPath.node.key.name : null) ||
  (path.isObjectMethod() ? path.node.key.name : null);

export async function portSources(root, destination) {
  const modules = [];
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'migrations') await walk(file);
        continue;
      }
      if (!entry.name.endsWith('.mjs')) continue;
      const name = relative(join(root, 'server'), file).replaceAll('\\', '/');
      if (
        [
          'app.mjs',
          'http-server.mjs',
          'web.mjs',
          'main.mjs',
          'manage.mjs',
          'store.mjs',
          'backup-service.mjs',
          'password.mjs',
          'assistant-document-export.mjs',
          'assistant-pdf-pages.mjs',
          'assistant-browser-relay.mjs',
        ].includes(name) ||
        name.endsWith('-worker.mjs')
      )
        continue;
      let code = await readFile(file, 'utf8');
      const override = join(root, 'sites', 'overrides', name);
      try {
        code = await readFile(override, 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const ast = parse(code, { sourceType: 'module' });
      modules.push({ name, ast, functions: [] });
    }
  }
  await walk(join(root, 'server'));
  const asyncNames = new Set(roots);
  const asyncFunctions = new WeakSet();
  const asyncCalls = new WeakSet();
  const transformedCalls = new WeakSet();
  for (const module of modules) {
    traverse(module.ast, {
      Function(path) {
        module.functions.push(path);
        if (path.node.async) {
          asyncFunctions.add(path.node);
          const name = nameOf(path);
          if (name) asyncNames.add(name);
        }
      },
    });
  }
  const isAsyncCallback = (argument) =>
    asyncFunctions.has(argument) || (t.isIdentifier(argument) && asyncNames.has(argument.name));
  const promiseConsumer = (path) =>
    path.parentPath.isMemberExpression() &&
    ['then', 'catch', 'finally'].includes(path.parentPath.node.property.name);
  function needsAwait(path) {
    const callee = path.node.callee;
    if (t.isIdentifier(callee)) return asyncNames.has(callee.name);
    if (t.isFunction(callee)) return asyncFunctions.has(callee);
    if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
      const property = callee.property.name;
      if (arrays.has(property) && path.node.arguments.some(isAsyncCallback)) return true;
      if (['get', 'all', 'run', 'exec'].includes(property))
        return (
          (t.isIdentifier(callee.object) && databaseObjects.has(callee.object.name)) ||
          (t.isCallExpression(callee.object) &&
            (callee.object.callee.property?.name === 'prepare' ||
              callee.object.callee.name === 'prepare'))
        );
      return (
        asyncNames.has(property) && !['get', 'all', 'run', 'record', 'write'].includes(property)
      );
    }
    return false;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const module of modules)
      traverse(module.ast, {
        VariableDeclarator(path) {
          if (t.isIdentifier(path.node.id) && path.node.init && !t.isFunction(path.node.init)) {
            const values = [];
            t.traverseFast(path.node.init, (node) => {
              if (t.isIdentifier(node)) values.push(node.name);
            });
            if (
              values.some((name) => asyncNames.has(name)) &&
              !asyncNames.has(path.node.id.name) &&
              !t.isCallExpression(path.node.init) &&
              !t.isAwaitExpression(path.node.init)
            ) {
              asyncNames.add(path.node.id.name);
              changed = true;
            }
          }
        },
        'CallExpression|OptionalCallExpression'(path) {
          if (!needsAwait(path) || promiseConsumer(path)) return;
          asyncCalls.add(path.node);
          const owner = path.getFunctionParent();
          if (!owner || asyncFunctions.has(owner.node)) return;
          asyncFunctions.add(owner.node);
          const name = nameOf(owner);
          if (name) asyncNames.add(name);
          changed = true;
        },
      });
  }
  for (const module of modules) {
    let useArrayHelper = false;
    traverse(module.ast, {
      ImportDeclaration(path) {
        if (path.node.source.value === 'node:fs/promises')
          path.node.source.value = relative(
            dirname(join(destination, module.name)),
            join(root, 'sites/io.mjs'),
          )
            .replaceAll('\\', '/')
            .replace(/^(?!\.)/, './');
      },
      Function(path) {
        if (asyncFunctions.has(path.node)) path.node.async = true;
      },
      'CallExpression|OptionalCallExpression': {
        exit(path) {
          if (!asyncCalls.has(path.node) || transformedCalls.has(path.node)) return;
          transformedCalls.add(path.node);
          const callee = path.node.callee;
          if (
            t.isMemberExpression(callee) &&
            arrays.has(callee.property.name) &&
            path.node.arguments.some(isAsyncCallback)
          ) {
            useArrayHelper = true;
            path.node.callee = t.memberExpression(
              t.identifier('asyncArray'),
              t.identifier(callee.property.name),
            );
            path.node.arguments.unshift(callee.object);
          }
          if (!path.parentPath.isAwaitExpression()) path.replaceWith(t.awaitExpression(path.node));
        },
      },
    });
    if (useArrayHelper)
      module.ast.program.body.unshift(
        t.importDeclaration(
          [t.importSpecifier(t.identifier('asyncArray'), t.identifier('asyncArray'))],
          t.stringLiteral(
            relative(dirname(join(destination, module.name)), join(root, 'sites/async-array.mjs'))
              .replaceAll('\\', '/')
              .replace(/^(?!\.)/, './'),
          ),
        ),
      );
    const output = join(destination, module.name);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, generate(module.ast, { comments: true }).code + '\n');
  }
  return { modules: modules.length, asyncFunctions: [...asyncNames].sort() };
}
