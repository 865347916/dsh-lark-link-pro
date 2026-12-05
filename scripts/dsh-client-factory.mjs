// Reproduces the DSH client-plugin lazy-CJS factory wrapper that the unpublished
// `clientBundle` tsdown preset (packages/client/tsdown.client.ts) emits.
// Contract: @deepseek-ai/dsh-client-modules README "Lazy-CJS model".
export function dshClientFactoryPlugin(id) {
  const header = [
    'window.__ModuleLoader__.load({',
    `\tid: ${JSON.stringify(id)},`,
    '\tfactory: (require) => {',
    '\t\tvar module = { exports: {} };',
    '\t\tvar exports = module.exports;',
    '\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
    '',
  ].join('\n')
  const footer = ['', '\t\treturn module.exports;', '\t}', '});', ''].join('\n')
  return {
    name: 'dsh-client-factory-wrapper',
    renderChunk(code) {
      const body = code
        .split('\n')
        // rolldown emits its own CJS ESM marker; the wrapper header owns that line.
        .filter((line) => !line.startsWith('Object.defineProperty(exports, Symbol.toStringTag,'))
        .filter((line) => line.trim().length > 0)
        .map((line) => '\t\t' + line)
        .join('\n')
      return header + body + footer
    },
  }
}

export const sharedOptions = {
  format: 'cjs',
  platform: 'neutral',
  clean: true,
  dts: false,
  sourcemap: false,
  minify: false,
  fixedExtension: false,
}