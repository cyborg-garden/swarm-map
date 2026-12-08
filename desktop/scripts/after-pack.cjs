// electron-builder hook: place the staged server in the app's resources.
//
// `extraResources` cannot do this: the packager drops every `node_modules`
// directory from extra resources, and the server needs its own. The hook runs
// before signing, so the server is covered by the app's signature.
'use strict'

const fs = require('fs')
const path = require('path')

exports.default = async function afterPack(context) {
  const from = path.join(__dirname, '..', 'build', 'server')
  if (!fs.existsSync(path.join(from, 'server.js'))) {
    throw new Error(`No staged server at ${from}. Run "npm run stage" first.`)
  }
  const resources =
    context.electronPlatformName === 'darwin'
      ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
      : path.join(context.appOutDir, 'resources')
  const to = path.join(resources, 'server')
  fs.rmSync(to, { recursive: true, force: true })
  fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true })
}
