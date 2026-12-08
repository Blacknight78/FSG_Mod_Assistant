/*  _______           __ _______               __         __   
   |   |   |.-----.--|  |   _   |.-----.-----.|__|.-----.|  |_ 
   |       ||  _  |  _  |       ||__ --|__ --||  ||__ --||   _|
   |__|_|__||_____|_____|___|___||_____|_____||__||_____||____|
   (c) 2022-present FSG Modding.  MIT License. */
/* eslint-disable sort-keys */
// Main Program

const superDebugCache = false
const appStartupStartedAt = performance.now()

const { app, BrowserWindow, ipcMain, shell, dialog, Menu, Tray, clipboard, net, session } = require('electron')

ipcMain.on('task:completedSound', (_, result) => {
	if ( require('./lib/taskCompletion').taskSucceeded(result) ) { shell.beep() }
})

const isPortable = Object.hasOwn(process.env, 'PORTABLE_EXECUTABLE_DIR')
const gotTheLock = app.requestSingleInstanceLock()

if ( !gotTheLock ) { app.quit() }

const { serveIPC }     = require('./lib/modUtilLib.js')
const { funcLib }      = require('./lib/modAssist_func_lib.js')
const { EventEmitter } = require('node:events')
const { AsyncLocalStorage } = require('node:async_hooks')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const StreamZip = require('node-stream-zip')
const { XMLParser } = require('fast-xml-parser')
const { checkItchUpdate, itchProjectURL, prepareDiscoveryItchZIPs, readDiscoveryFileInfo, streamDiscoveryItchZIP } = require('./lib/itchUpdateCheck.js')
const { fetchItchDiscoveryFeed, mergeItchDiscoveryListings } = require('./lib/itchModDiscovery.js')
const remoteCheckDiagnostics = new AsyncLocalStorage()
const modUpdateDiagnostics = new AsyncLocalStorage()
const vaultMutationContext = new AsyncLocalStorage()
let activeVaultMutations = 0
let exclusiveVaultImport = false
let closeAppAnyway = false
let appConfirmRequestID = 0
const appConfirmRequests = new Map()
const vaultWindowBusy = new Set()
const vaultModHubRefreshCancellations = new Set()
let rendererBusyUntil = 0

function markMainRendererActivity(reason = 'unknown') {
	const oldBusyUntil = rendererBusyUntil
	rendererBusyUntil = Math.max(rendererBusyUntil, performance.now() + 8000)
	if ( oldBusyUntil < performance.now() ) {
		serveIPC.log?.info?.('performance', `Renderer activity detected; deferring idle work reason=${reason}`)
	}
}

function mainRendererIdleDelay() {
	return Math.max(0, rendererBusyUntil - performance.now())
}

async function withVaultMutation(operation, exclusive = false) {
	if ( vaultMutationContext.getStore() ) { return operation() }
	if ( exclusiveVaultImport || (exclusive && activeVaultMutations > 0) ) {
		throw new Error('Another Vault operation is running. Wait for it to finish and retry.')
	}
	activeVaultMutations++
	if ( exclusive ) { exclusiveVaultImport = true }
	try { return await vaultMutationContext.run(true, operation) } finally {
		activeVaultMutations--
		// Only the exclusive owner can reach this release; other callers are rejected above.
		// eslint-disable-next-line require-atomic-updates
		if ( exclusive ) { exclusiveVaultImport = false }
	}
}

function activeCloseBlockers() {
	const blockers = []
	if ( activeVaultMutations > 0 ) {
		const operationText = activeVaultMutations === 1 ? 'Vault file operation' : `${activeVaultMutations.toString()} Vault file operations`
		blockers.push(operationText)
	}
	if ( vaultWindowBusy.size !== 0 ) {
		const operationText = vaultWindowBusy.size === 1 ? 'Vault window task' : `${vaultWindowBusy.size.toString()} Vault window tasks`
		blockers.push(operationText)
	}
	if ( serveIPC.isProcessing ) { blockers.push('Mod folder scan') }
	if ( serveIPC.isDownloading ) { blockers.push('Download or file copy') }
	if ( serveIPC.isZipExporting ) { blockers.push('ZIP export') }
	return blockers
}

function showCloseBlockedWarning(blockers) {
	if ( !serveIPC.windowLib.isValid('main') ) { return }
	const mainWindow = serveIPC.windowLib.win.main
	if ( mainWindow.isMinimized() || !mainWindow.isVisible() ) { mainWindow.show() }
	mainWindow.focus()
	mainWindow.webContents.send('app:closeBlocked', { blockers })
	serveIPC.log.info('app-close', `Close blocked while background tasks are running: ${blockers.join(', ')}`)
}

function namedWindowFromWebContents(webContents) {
	for ( const [name, targetWindow] of Object.entries(serveIPC.windowLib.win) ) {
		if ( targetWindow?.webContents === webContents ) { return name }
	}
	return null
}

function showBackgroundCloseBlockedWarning(targetWindow, winName, channel, blockers) {
	if ( targetWindow.isMinimized() || !targetWindow.isVisible() ) { targetWindow.show() }
	targetWindow.focus()
	targetWindow.webContents.send(channel, { blockers })
	serveIPC.log.info('app-close', `${winName} close blocked while background tasks are running: ${blockers.join(', ')}`)
}

function guardMainWindowClose(event) {
	if ( closeAppAnyway ) { return }
	const blockers = activeCloseBlockers()
	if ( blockers.length === 0 ) { return }
	event.preventDefault()
	showCloseBlockedWarning(blockers)
}

function attachBackgroundCloseGuard(winName, channel) {
	if ( !serveIPC.windowLib.isValid(winName) ) { return }
	const targetWindow = serveIPC.windowLib.win[winName]
	if ( targetWindow.__backgroundCloseGuardAttached === true ) { return }
	targetWindow.__backgroundCloseGuardAttached = true
	const targetWebContentsID = targetWindow.webContents.id
	targetWindow.on('closed', () => {
		if ( winName === 'vault' ) { vaultWindowBusy.delete(targetWebContentsID) }
	})
	targetWindow.on('close', (event) => {
		const blockers = activeCloseBlockers()
		if ( blockers.length === 0 ) { return }
		event.preventDefault()
		showBackgroundCloseBlockedWarning(targetWindow, winName, channel, blockers)
	})
}

function requestAppConfirm(options = {}) {
	if ( !serveIPC.windowLib.isValid('main') ) { return Promise.resolve(false) }
	const mainWindow = serveIPC.windowLib.win.main
	if ( mainWindow.isMinimized() || !mainWindow.isVisible() ) { mainWindow.show() }
	mainWindow.focus()
	appConfirmRequestID++
	const requestID = appConfirmRequestID.toString()
	const payload = {
		cancelText : options.cancelText ?? 'Cancel',
		focusCancel : options.focusCancel === true,
		id         : requestID,
		hideCancel : options.hideCancel === true,
		message    : options.message ?? '',
		okClass    : options.okClass ?? 'btn-primary',
		okText     : options.okText ?? 'OK',
		subtitle   : options.subtitle ?? 'FSG Mod Assistant',
		title      : options.title ?? 'Confirm action',
	}
	return new Promise((resolve) => {
		appConfirmRequests.set(requestID, resolve)
		mainWindow.webContents.send('app:confirmRequest', payload)
	})
}

async function measureModUpdate(stream, download, operation) {
	const startedAt = performance.now()
	const stats = {}
	let ok = false
	try {
		const result = await modUpdateDiagnostics.run(stats, operation)
		ok = true
		return result
	} finally {
		const fields = Object.entries(stats).filter(([, value]) => Number.isFinite(value)).map(([key, value]) => `${key}=${value.toFixed(1)}`).join(' ')
		serveIPC.log.info('performance', `Mod update execution stream=${stream} mod=${JSON.stringify(download?.modName ?? '')} ok=${ok} totalMS=${(performance.now() - startedAt).toFixed(1)} ${fields}`)
	}
}

async function measureModUpdatePhase(phase, operation) {
	const startedAt = performance.now()
	try { return await operation() } finally {
		addPerformanceStat(modUpdateDiagnostics.getStore(), phase, performance.now() - startedAt)
	}
}
const crypto           = require('node:crypto')
const http             = require('node:http')
const path             = require('node:path')
const fs               = require('node:fs')
const fsPromise        = require('node:fs/promises')
const { Worker }       = require('node:worker_threads')
const zlib             = require('node:zlib')
const Store            = require('electron-store')
const {
	GOOGLE_DEVICE_CODE_URL,
	GOOGLE_TOKEN_URL,
	buildAuthCodeTokenBody,
	buildDriveAuthURL,
	buildDeviceCodeBody,
	buildDeviceTokenBody,
	buildRefreshTokenBody,
	createPKCEChallenge,
	createPKCEVerifier,
	driveCreateURL,
	driveAnyoneReaderPermission,
	driveDownloadURL,
	driveFilesURL,
	driveFolderMetadata,
	driveManifestMetadata,
	driveMultipartBody,
	drivePermissionURL,
	driveUploadURL,
} = require('./lib/driveManifestClient.js')
const {
	createDriveCollectionLink,
	parseDriveCollectionLink,
} = require('./lib/driveManifestLink.js')

function loadBuildInfo() {
	try {
		const buildInfo = JSON.parse(fs.readFileSync(path.join(__dirname, 'build-info.json')))
		if ( typeof buildInfo?.label === 'string' && buildInfo.label !== '' ) { return buildInfo }
	} catch {
		// Development runs may not have a generated build-info file yet.
	}
	return {
		branch  : 'development',
		builtAt : 'development',
		commit  : 'development',
		dirty   : true,
		label   : `${app.getVersion()}+development`,
		version : app.getVersion(),
	}
}

const appBuildInfo = loadBuildInfo()

serveIPC.log = new (require('./lib/modUtilLib')).ma_logger('modAssist', app, 'assist.log', gotTheLock)
funcLib.general.doBootLog()
serveIPC.log.info('performance', `App build ${appBuildInfo.label} version=${appBuildInfo.version} commit=${appBuildInfo.commit} branch=${appBuildInfo.branch} dirty=${appBuildInfo.dirty === true}`)

serveIPC.l10n           = new (require('./lib/modUtilLib')).translator(null, !app.isPackaged)
serveIPC.l10n.mcVersion = appBuildInfo.label
serveIPC.icon.tray      = funcLib.general.getPackPathRender('img', 'icon.ico')

const __ = (x) => serveIPC.l10n.syncStringLookup(x)

class queueEmitter extends EventEmitter {}
const modQueueRunner = new queueEmitter()

/**
 * @typedef referenceFunctions
 * @property {function} gameLauncher launch the game
 * @property {function} processModFolders process mod folders
 * @property {function} readGameLog read the game log
 * @property {function} refreshClientModList refresh mod list in client
 * @property {function} refreshUpdateList refresh update candidates after mod processing
 * @property {function} refreshTransientStatus refresh status flags in client
 * @property {function} toggleMiniWindow toggle mini window on and off
 */

serveIPC.refFunc = {
	gameLauncher           : funcLib.gameLauncher,
	processModFolders      : processModFolders,
	refreshClientModList   : refreshClientModList,
	refreshTransientStatus : refreshTransientStatus,
	refreshUpdateList      : refreshUpdateList,
	toggleMiniWindow       : toggleMiniWindow,
}

serveIPC.windowLib = new (require('./lib/modAssist_window_lib.js')).windowLib()
serveIPC.log.dangerCallBack = () => { serveIPC.isDebugDanger = true }

serveIPC.isModCacheDisabled = superDebugCache && !(app.isPackaged)

process.on('uncaughtException',  (err, origin) => { funcLib.general.handleUnhandled('exception', err, origin) })
process.on('unhandledRejection', (err, origin) => { funcLib.general.handleUnhandled('rejection', err, origin) })

if ( process.platform === 'win32' && app.isPackaged && gotTheLock && !isPortable ) { funcLib.general.initUpdater() }

function logPerformanceDuration(label, startedAt, extraDetail = '') {
	const detailText = extraDetail === '' ? '' : ` ${extraDetail}`
	serveIPC.log.info('performance', `${label} took ${(performance.now() - startedAt).toFixed(1)} ms${detailText}`)
}

function addPerformanceStat(stats, key, elapsedMS) {
	if ( typeof stats !== 'object' || stats === null ) { return }
	stats[key] = (stats[key] ?? 0) + elapsedMS
}

function addPerformanceSample(stats, key, sample, limit = 5) {
	if ( typeof stats !== 'object' || stats === null || typeof sample !== 'string' || sample === '' ) { return }
	stats[key] ??= []
	if ( stats[key].length < limit ) { stats[key].push(sample) }
}

function incrementPerformanceStat(stats, key, count = 1) {
	if ( typeof stats !== 'object' || stats === null ) { return }
	stats[key] = (stats[key] ?? 0) + count
}

function escapeBasicHTML(value) {
	return (typeof value === 'string' ? value : `${value ?? ''}`)
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll('\'', '&#39;')
}

function sendMainLoading(channel, ...args) {
	serveIPC.windowLib.sendToValidWindow('main', `loading:${channel}`, ...args)
}

function collectionModDeleteTargets(collectionKey) {
	const collectionFolder = serveIPC.modCollect.mapCollectionToFolder(collectionKey)
	const collection = serveIPC.modCollect.allModList?.[collectionKey]
	if ( typeof collectionFolder !== 'string' || collectionFolder === '' || typeof collection?.mods !== 'object' ) { return [] }
	const seenPaths = new Set()
	const targets = []
	for ( const modRecord of Object.values(collection.mods) ) {
		const fullPath = modRecord?.fileDetail?.fullPath
		if ( typeof fullPath !== 'string' || fullPath === '' ) { continue }
		if ( !isPathInsideFolder(fullPath, collectionFolder) ) { continue }
		const resolvedPath = path.resolve(fullPath)
		const pathKey = process.platform === 'win32' ? resolvedPath.toLocaleLowerCase() : resolvedPath
		if ( seenPaths.has(pathKey) || !fs.existsSync(resolvedPath) ) { continue }
		seenPaths.add(pathKey)
		targets.push({
			isFolder : modRecord?.fileDetail?.isFolder === true,
			modName  : modRecord?.fileDetail?.shortName ?? path.basename(resolvedPath, path.extname(resolvedPath)),
			path     : resolvedPath,
		})
	}
	return targets
}

async function deleteAllCollectionMods(collectionKey) {
	const collectionName = serveIPC.modCollect.mapCollectionToName(collectionKey) ?? collectionKey
	const targets = collectionModDeleteTargets(collectionKey)
	if ( targets.length === 0 ) {
		serveIPC.windowLib.doDialogBox('main', {
			message : `${collectionName} does not have any detected mod files to delete.`,
			type    : 'info',
		})
		return
	}

	const folderCount = targets.filter((target) => target.isFolder).length
	const fileCount = targets.length - folderCount
	const sampleNames = targets.slice(0, 5).map((target) => `- ${target.modName}`).join('\n')
	const extraText = targets.length > 5 ? `\n- and ${targets.length - 5} more` : ''
	const confirmed = await requestAppConfirm({
		cancelText : 'Cancel',
		message    : [
			`Delete all mods from ${collectionName}?`,
			'',
			`This will move ${targets.length} detected mod item${targets.length === 1 ? '' : 's'} from "${collectionName}" to the Windows Recycle Bin.`,
			'',
			`Files: ${fileCount}`,
			`Folders: ${folderCount}`,
			'',
			'This does not delete Vault copies or backups.',
			'',
			'First items:',
			sampleNames,
			extraText,
		].join('\n'),
		okClass    : 'btn-danger',
		okText     : 'Delete all mods',
		subtitle   : 'This does not delete Vault copies or backups.',
		title      : 'Delete collection mods',
	})
	if ( !confirmed ) { return }

	let deleted = 0
	const failures = []
	sendMainLoading('titles', 'Deleting Mods', `Deleting mods from ${escapeBasicHTML(collectionName)}`, '')
	sendMainLoading('total', targets.length)
	await targets.reduce(async (previous, target, index) => {
		await previous
		try {
			await shell.trashItem(target.path)
			deleted++
		} catch (err) {
			failures.push(`${target.modName}: ${err.message}`)
		}
		sendMainLoading('current', index + 1)
	}, Promise.resolve())
	funcLib.general.toggleFolderDirty()
	await processModFoldersAndWait()
	sendMainLoading('hide')

	const failureText = failures.length === 0 ? '' : `\n\nFailed to delete ${failures.length} item${failures.length === 1 ? '' : 's'}:\n${failures.slice(0, 8).join('\n')}${failures.length > 8 ? `\n...and ${failures.length - 8} more` : ''}`
	await requestAppConfirm({
		hideCancel : true,
		message : `Deleted ${deleted} mod item${deleted === 1 ? '' : 's'} from ${collectionName}.${failureText}`,
		okClass : failures.length === 0 ? 'btn-primary' : 'btn-warning',
		okText  : 'OK',
		subtitle : failures.length === 0 ? 'Collection cleanup completed.' : 'Collection cleanup completed with warnings.',
		title   : failures.length === 0 ? 'Collection mods deleted' : 'Collection delete warning',
	})
}

funcLib.wizard.initMain()

// const { modFileCollection, modPackChecker, saveFileChecker, savegameTrack, csvFileChecker } = require('./lib/modCheckLib.js')
const { modFileCollection, csvFileChecker, savegameTrack, inputBinds } = require('./lib/modCheckLib.js')
const { parseModFirstPass, parseModLastPass, parseSaveGame } = require('fs_mod_parser_neon')

const settingDefault = new (require('./lib/modAssist_window_lib.js')).defaultSettings()

const storeLoadStartedAt = performance.now()
serveIPC.isFirstRun = !fs.existsSync(path.join(app.getPath('userData'), 'config.json'))

serveIPC.storeSet         = new Store({schema : settingDefault.defaults, migrations : settingDefault.migrateBase, clearInvalidConfig : true })
serveIPC.storeCache       = new (require('./lib/modUtilLib.js')).modCacheManager(app.getPath('userData'))
serveIPC.storeSites       = new Store({name : 'mod_source_site', migrations : settingDefault.migrateSite, clearInvalidConfig : true})
serveIPC.storeNote        = new Store({name : 'col_notes', clearInvalidConfig : true})
serveIPC.storeHistory     = new Store({name : 'collection_history', clearInvalidConfig : true})
serveIPC.storeModHubDownloads = new Store({name : 'modhub_download_reports', clearInvalidConfig : true})
serveIPC.storeDrive       = new Store({name : 'google_drive', clearInvalidConfig : true})

let vaultStore = null
let vaultStartupData = null
Object.defineProperty(serveIPC, 'storeLibrary', {
	get() {
		if ( vaultStore === null ) {
			const startedAt = performance.now()
			vaultStore = new Store({ name : 'mod_library', clearInvalidConfig : true })
			logPerformanceDuration('Vault store opened on demand', startedAt)
		}
		return vaultStore
	},
})

function loadVaultStartupData() {
	if ( vaultStartupData !== null ) { return vaultStartupData }
	const startedAt = performance.now()
	vaultStartupData = new Promise((resolve, reject) => {
		const worker = new Worker(path.join(__dirname, 'lib', 'vaultStartupWorker.js'), {
			workerData : path.join(app.getPath('userData'), 'mod_library.json'),
		})
		worker.once('message', resolve)
		worker.once('error', reject)
		worker.once('exit', (code) => { reject(new Error(`Vault startup worker exited without delivering data (code ${code})`)) })
	}).then((data) => {
		logPerformanceDuration('Vault startup data read in worker', startedAt)
		return data
	}).catch((err) => {
		serveIPC.log.warning('mod-vault', `Unable to read Vault startup data: ${err.message}`)
		return { records : [], remoteUpdateCache : {} }
	})
	return vaultStartupData
}

serveIPC.windowLib.loadSettings()
logPerformanceDuration('Store and settings load', storeLoadStartedAt)

const modCacheCheckStartedAt = performance.now()
funcLib.general.doModCacheCheck() // Check and upgrade Mod Cache & Mod Detail Cache
logPerformanceDuration('Mod cache check', modCacheCheckStartedAt)

serveIPC.modCollect = new modFileCollection( app.getPath('home'), modQueueRunner )

// MARK: sidebar buttons
ipcMain.on('files:openModHubID', (_, hubID) => { shell.openExternal(funcLib.general.doModHub(hubID)) })
ipcMain.on('main:userActivity', (_, reason = 'unknown') => { markMainRendererActivity(reason) })
ipcMain.on('files:openModHub',   (_, modID) => {
	const thisMod   = serveIPC.modCollect.modColUUIDToRecord(modID)

	if ( thisMod.modHub.id !== null ) {
		shell.openExternal(funcLib.general.doModHub(thisMod.modHub.id))
	}
})
ipcMain.on('files:openExtSite',  (_, modID) => {
	const thisMod     = serveIPC.modCollect.modColUUIDToRecord(modID)
	const thisModSite = serveIPC.storeSites.get(thisMod.fileDetail.shortName, null)

	if ( thisModSite !== null ) { shell.openExternal(thisModSite) }
})

ipcMain.on('files:openExplore',  (_, modID)    => {
	const thisMod = serveIPC.modCollect.modColUUIDToFolderAndRecord(modID)

	if ( thisMod.mod !== null ) {
		const recordPath = path.resolve(thisMod.mod.fileDetail.fullPath)
		const targetPath = isPathInsideFolder(recordPath, path.resolve(thisMod.folder)) ?
			recordPath :
			path.join(thisMod.folder, path.basename(thisMod.mod.fileDetail.fullPath))
		shell.showItemInFolder(targetPath)
	}
})

// MARK: file manage
ipcMain.handle('files:list',      (_, mode, mods) => getCopyMoveDelete(mode, mods))
ipcMain.handle('files:list:favs', ()              => getCopyMoveDelete('copyFavs', ...serveIPC.modCollect.getFavoriteCollectionFiles()))
ipcMain.handle('files:disableSelected', async (event, payload) => disableSelectedCollectionMods(payload, fileBatchProgress(event)))
ipcMain.handle('files:disabledList', async (_, payload) => listDisabledCollectionMods(payload))
ipcMain.handle('files:restoreDisabled', async (event, payload) => restoreDisabledCollectionMods(payload, fileBatchProgress(event)))
ipcMain.handle('files:drop', async (_, files) => {
	if ( files.length === 1 && files[0].endsWith('.csv') ) {
		new csvFileChecker(files[0]).getInfo().then((results) => {
			serveIPC.windowLib.createNamedWindow('save', {
				collectKey   : null,
				thisSaveGame : results,
			})
		})
		return
	} else if ( files.length === 1 && files[0].endsWith('.json') ) {
		// HANDLE JSON IMPORT
		funcLib.general.importJSON_process(files[0])
		return
	} else if ( files.length === 1 && files[0].endsWith('.zip') ) {
		// Handles ZIP packs, ZIP save game, and finally single ZIP add
		const saveResult = JSON.parse(parseSaveGame(files[0]))
		
		if ( saveResult.isValid ) {
			serveIPC.windowLib.createNamedWindow('save', {
				collectKey   : null,
				thisSaveGame : saveResult,
			})
			return
		}
		// expect [t/f, file list array]
		const quickParseMod = JSON.parse(parseModFirstPass(files[0]))
		return getCopyMoveDelete('import', null, null, files, [quickParseMod.fileDetail.isModPack, quickParseMod.fileDetail.zipFiles])
	}
	return getCopyMoveDelete('import', null, null, files, false)
})

function sendCopyMoveDelete(event, operation, modIDS) {
	const payload = getCopyMoveDelete(operation, modIDS)
	if ( payload === null ) { return }
	if ( event?.sender !== undefined && !event.sender.isDestroyed() ) {
		event.sender.send('files:operation', operation, payload)
		return
	}
	serveIPC.windowLib.sendToValidWindow('main', 'files:operation', operation, payload)
}

function getCopyMoveDelete(operation, modIDS, multiSource = null, fileList = null, zipImport = false) {
	if ( modIDS === null || modIDS.length !== 0 ) {
		const isHolding = modIDS !== null ? serveIPC.storeNote.get(`${modIDS[0].split('--')[0]}.notes_holding`, false) : false
		return {
			isHoldingPen     : isHolding,
			isZipImport      : zipImport === false ? false : zipImport[0],
			multiDestination : isHolding && ( operation === 'copy' || operation === 'move' ),
			multiSource      : multiSource,
			operation        : operation,
			originCollectKey : modIDS !== null ? modIDS[0].split('--')[0] : '',
			rawFileList      : fileList,
			records          : modIDS !== null ? serveIPC.modCollect.modColUUIDsToRecords(modIDS) : [],
			zipFiles         : zipImport === false || zipImport[0] === false ? null : zipImport[1],
		}
	}
	return null
}

// MARK: folder manage
ipcMain.handle('folders:activate', async (_, CKey) => funcLib.gameSet.change(CKey) )
ipcMain.on('folders:addDirect', (event, potentialFolder, version) => {
	funcLib.processor.addFolderTracking(potentialFolder, version)
	event.sender.send('settings:invalidate')
})
ipcMain.on('folders:addDrop', (_, newFolder) => {
	funcLib.processor.addFolderTracking(newFolder)
	processModFolders()
})
ipcMain.on('folders:add', (notify_import = false) => {
	funcLib.general.showFileDialog({
		defaultPath : serveIPC.path.last ?? app.getPath('home'),
		filterAll   : false,
		parent      : notify_import ? 'importjson' : 'main',
		
		callback    : (result) => {
			const potentialFolder = result.filePaths[0]

			serveIPC.path.last = path.resolve(path.join(potentialFolder, '..'))
			funcLib.processor.addFolderTracking(potentialFolder, null, notify_import)
			if ( notify_import ) {
				serveIPC.windowLib.sendToValidWindow('importjson', 'importjson:folder', {
					folder     : result.filePaths[0],
					collectKey : serveIPC.modCollect.getFolderHash(result.filePaths[0]),
					contents   : fs.readdirSync(result.filePaths[0]).length,
				})
			}
			processModFolders()
		},
	})
})
ipcMain.on('folders:edit',    () => {
	serveIPC.isFoldersEdit = ! serveIPC.isFoldersEdit
	refreshClientModList(false)
	if ( ! serveIPC.isFoldersEdit ) { processModFolders(true) }
})
ipcMain.on('folders:reload', () => { processModFolders(true) })
ipcMain.on('folders:open',   (_, CKey) => { shell.openPath(serveIPC.modCollect.mapCollectionToFolder(CKey)) })
ipcMain.on('folders:remove', async (_, CKey) => {
	const folder = serveIPC.modCollect.mapCollectionToFolder(CKey)
	if ( typeof folder !== 'string' || !serveIPC.modFolders.has(folder) ) { return }
	const confirmed = await requestAppConfirm({
		cancelText  : __('file_op_key_esc'),
		focusCancel : true,
		message     : `${__('remove_folder_message')}\n\n${folder}`,
		okClass     : 'btn-warning',
		okText      : 'Stop tracking',
		subtitle    : 'The folder and its mod files stay on disk.',
		title       : __('remove_folder__title'),
	})
	if ( !confirmed ) {
		serveIPC.log.info('folder-opts', 'Folder remove canceled', folder)
		return
	}
	if ( serveIPC.modCollect.mapCollectionToFolder(CKey) !== folder || !serveIPC.modFolders.delete(folder) ) {
		serveIPC.log.warning('folder-opts', 'Folder NOT removed from tracking', folder)
		return
	}
	serveIPC.log.notice('folder-opts', 'Folder removed from tracking', folder)
	funcLib.prefs.saveFolders()
	serveIPC.modCollect.removeCollection(CKey)
	invalidateModLibrarySummary()
	funcLib.general.toggleFolderDirty()
	refreshClientModList(false)
})
ipcMain.on('folders:alpha', () => {
	const newOrder = []
	const collator = new Intl.Collator()

	for ( const collectKey of serveIPC.modCollect.collections ) {
		newOrder.push({
			collectKey : collectKey,
			name       : serveIPC.modCollect.mapCollectionToName(collectKey),
			path       : serveIPC.modCollect.mapCollectionToFolder(collectKey),
		})
	}

	newOrder.sort((a, b) =>
		collator.compare(a.name, b.name) ||
		collator.compare(a.collectKey, b.collectKey)
	)

	const newModFolders    = new Set()
	const newModSetOrder   = new Set()

	for ( const orderPart of newOrder ) {
		newModFolders.add(orderPart.path)
		newModSetOrder.add(orderPart.collectKey)
	}

	serveIPC.modFolders.modFolders         = newModFolders
	serveIPC.modCollect.newCollectionOrder = newModSetOrder

	funcLib.prefs.saveFolders()

	refreshClientModList(false)
})
ipcMain.on('folders:set', (_, from, to) => {
	const newOrder    = [...serveIPC.modFolders]
	const item        = newOrder.splice(from, 1)[0]

	newOrder.splice(to, 0, item)

	const newSetOrder = newOrder.map((thisPath) => serveIPC.modCollect.mapFolderToCollection(thisPath))

	serveIPC.modFolders                    = new Set(newOrder)
	serveIPC.modCollect.newCollectionOrder = new Set(newSetOrder)

	funcLib.prefs.saveFolders()

	refreshClientModList(false)
})


ipcMain.on('importjson:download', (_, collectKey, uri, unpack) => {
	funcLib.general.importJSON_download(uri, unpack, collectKey)
})


// MARK: i18n
ipcMain.handle('i18n:langList',   () => serveIPC.l10n.getLangList() )
ipcMain.handle('i18n:lang', (_e, newValue = null) => {
	if ( newValue !== null ) {
		serveIPC.l10n.currentLocale = newValue
		serveIPC.storeSet.set('force_lang', serveIPC.l10n.currentLocale)
		serveIPC.windowLib.refreshL10n()
	}
	return serveIPC.l10n.currentLocale
})
ipcMain.handle('i18n:get', async (_, key, version = 25) => {
	switch (key) {
		case 'app_name':
			return serveIPC.l10n.getTextOverride(key, version, { prefix : '<i class="fsico-ma-large"></i>' })
		case 'app_version' :
			return serveIPC.l10n.getTextOverride(key, version, { newText : appBuildInfo.label })
		case 'game_icon' :
			return serveIPC.l10n.getTextOverride(key, version, { newText : `<i class="fsico-ver-${funcLib.prefs.ver()}"></i>` })
		case 'game_icon_lg' :
			return serveIPC.l10n.getTextOverride(key, version, { newText : `<i class="fsico-ver-${funcLib.prefs.ver()}"></i>` })
		case 'clean_cache_size' : {
			try {
				const cacheSize = fs.statSync(path.join(app.getPath('userData'), 'mod_cache.json')).size/(1024*1024)
				const iconSize  = fs.statSync(path.join(app.getPath('userData'), 'mod_icons.json')).size/(1024*1024)
				const itemSize  = fs.statSync(path.join(app.getPath('userData'), 'mod_items.json')).size/(1024*1024)
				return serveIPC.l10n.getTextOverride(key, version, { suffix : ` ${cacheSize.toFixed(2)}MB / ${iconSize.toFixed(2)}MB / ${itemSize.toFixed(2)}MB` })
			} catch {
				return serveIPC.l10n.getTextOverride(key, version, { suffix : ' 0.00MB' })
			}
		}
		case 'clear_malware_size' :
			return serveIPC.l10n.getTextOverride(key, version, { newText : `[ ${serveIPC.storeSet.get('suppress_malware', []).join(', ')} ]` })
		default :
			return serveIPC.l10n.getText(key, version)
	}
})


// MARK: collect IPC
ipcMain.handle('collect:bindConflict', () => serveIPC.modCollect.renderBindConflict() )
ipcMain.handle('collect:malware',      () => ({ dangerModsSkip : serveIPC.whiteMalwareList, suppressList : serveIPC.storeSet.get('suppress_malware', []) }))
ipcMain.handle('collect:all',          () => serveIPC.modCollect.toRenderer())
ipcMain.handle('collect:resolveList',  (_, shortName) => serveIPC.modCollect.modVerListFiltered(shortName))
ipcMain.handle('collect:name',         (_, key) => key === 'vault' ? 'Mod Vault' : serveIPC.modCollect.mapCollectionToName(key))
ipcMain.handle('mod:modColUUID', (_, fullUUID) => serveIPC.modCollect.renderMod(fullUUID))


// MARK: detail
ipcMain.handle('detail:getMod', async (_, fullUUID) => {
	if ( fullUUID.startsWith('vault--') ) { return getVaultDetailRecord(fullUUID.slice(7)) }
	const thisMod = await serveIPC.modCollect.detailMod(fullUUID)
	if ( thisMod[0] === null ) { return null }
	if ( thisMod[0].includeDetail === 2 ) {
		return thisMod
	}
	return serveIPC.modCollect.getAndUpdateDetail(fullUUID)
})
ipcMain.on('dispatch:detail', (_, thisMod) => { openDetailWindow(thisMod) })

function openDetailWindow(thisMod, focusTarget = 'main') {
	if ( typeof thisMod !== 'string' || thisMod === '' ) { return }
	const ver = funcLib.prefs.ver() > 17 ? funcLib.prefs.ver() : 19
	return serveIPC.windowLib.createNamedMulti(`detail${ver}`, {
		focusTarget,
		instanceKey : thisMod,
		queryString : `mod=${thisMod}`,
	})
}


// MARK: compare
ipcMain.on('dispatch:compare', (_, compareArray) => {
	const compareSet = new Set(compareArray)
	openCompareWindow([...compareSet])
})
ipcMain.handle('compare:get', () => Object.fromEntries(serveIPC.compareMap))
ipcMain.handle('compare:clear', () => {
	serveIPC.compareMap.clear()
	return Object.fromEntries(serveIPC.compareMap)
})
ipcMain.handle('compare:remove', (_, compareObj) => {
	serveIPC.compareMap.delete(compareObj)
	return Object.fromEntries(serveIPC.compareMap)
})
function openCompareWindow(compareArray) {
	if ( Array.isArray(compareArray) ) {
		for ( const compareObj of compareArray ) {
			const compareKey = compareObj.internal ? compareObj.key : `${compareObj.source}--${compareObj.key}`
			serveIPC.compareMap.set(compareKey, compareObj)
		}
	}
	const curVer = funcLib.prefs.ver()
	serveIPC.windowLib.raiseOrOpen(`compare${curVer}`, () => {
		serveIPC.windowLib.sendToValidWindow(`compare${curVer}`, 'win:forceRefresh')
	})
}


// MARK: basegame
ipcMain.on('dispatch:basegame', (_, pageObj = { type : null, page : null}) => { openBaseGameWindow(pageObj.type, pageObj.page) })
ipcMain.on('basegame:folder', (_e, folderParts) => {
	const curVer   = funcLib.prefs.ver()
	const gamePath = path.dirname(funcLib.prefs.verGet('game_path', curVer))

	if ( typeof gamePath !== 'string') { return }

	const dataPathParts = gamePath.split(path.sep)
	const dataPath      = path.join(...(dataPathParts[dataPathParts.length - 1] === 'x64' ? dataPathParts.slice(0, -1) : dataPathParts), 'data', ...folderParts)
	
	if ( fs.existsSync(dataPath) ) {
		shell.openPath(dataPath)
	} else {
		serveIPC.log.danger('basegame-browser', 'Could not find specified folder!', dataPath)
	}
})

function openBaseGameWindow(type = null, page = null) {
	const curVersion = funcLib.prefs.ver()
	serveIPC.windowLib.raiseOrOpen(`basegame${curVersion}`, () => {
		serveIPC.windowLib.setWindowURL(
			`basegame${curVersion}`,
			( type === null || page === null ) ? null : { page : page, type : type }
		)
	})
}


// #region context menu
ipcMain.on('context:copy', (event) => {
	const menu = Menu.buildFromTemplate(funcLib.menu.snip_copy())
	menu.popup(BrowserWindow.fromWebContents(event.sender))
})
ipcMain.on('context:cutCopyPaste', (event) => {
	const menu = Menu.buildFromTemplate(funcLib.menu.snip_cut_copy_paste())
	menu.popup(BrowserWindow.fromWebContents(event.sender))
})
ipcMain.on('context:find', (event, thisMod) => {
	const menu = Menu.buildFromTemplate(funcLib.menu.page_find(thisMod))
	menu.popup(BrowserWindow.fromWebContents(event.sender))
})
ipcMain.on('context:vault', async (event, payload = {}) => {
	const startedAt = performance.now()
	const stats = {
		buildMS       : 0,
		collectionsMS : 0,
		detailMS      : 0,
		popupMS       : 0,
		submenuMS     : 0,
	}
	let stepStartedAt = performance.now()
	const detailTarget = vaultDetailTarget(payload)
	addPerformanceStat(stats, 'detailMS', performance.now() - stepStartedAt)
	stepStartedAt = performance.now()
	const collections = await getVaultCollections()
	addPerformanceStat(stats, 'collectionsMS', performance.now() - stepStartedAt)
	const sender = event.sender
	const ownerWindow = BrowserWindow.fromWebContents(sender)
	const modLabel = payload.modName || payload.fileName || 'Vault mod'
	stepStartedAt = performance.now()
	const copyMenu = collections.map((collection) => ({
		click : async () => {
			try {
				let result = await copyVaultRecordToCollection({
					collectionKey : collection.key,
					hash          : payload.hash,
					overwrite     : false,
				})
				if ( result.needsOverwrite ) {
					const userChoice = dialog.showMessageBoxSync(ownerWindow, {
						buttons   : ['Replace existing mod', 'Cancel'],
						cancelId  : 1,
						defaultId : 1,
						message   : `${result.fileName} already exists in ${result.collectionName}.\n\nReplace it with this Vault copy? The existing file will be backed up first.`,
						title     : 'Replace existing mod?',
						type      : 'question',
					})
					if ( userChoice !== 0 ) {
						if ( !sender.isDestroyed() ) { sender.send('vault:contextResult', { action : 'copy', cancelled : true }) }
						return
					}
					result = await copyVaultRecordToCollection({
						collectionKey : collection.key,
						hash          : payload.hash,
						overwrite     : true,
					})
				}
				if ( !sender.isDestroyed() ) { sender.send('vault:contextResult', { action : 'copy', ...result }) }
			} catch (err) {
				if ( !sender.isDestroyed() ) { sender.send('vault:contextResult', { action : 'copy', error : err.message, ok : false }) }
			}
		},
		icon  : serveIPC.windowLib.contextIcons.collection,
		label : collection.name,
	}))
	addPerformanceStat(stats, 'submenuMS', performance.now() - stepStartedAt)

	stepStartedAt = performance.now()
	const template = [
		funcLib.menu.icon(modLabel, null, 'mod', { enabled : false }),
		funcLib.menu.sep,
		funcLib.menu.iconL10n(
			'context_mod_detail',
			detailTarget === null ? null : () => { openDetailWindow(detailTarget, 'vault') },
			'modDetail',
			{ enabled : detailTarget !== null }
		),
		funcLib.menu.sep,
		funcLib.menu.iconL10n('copy_to_list', null, 'fileCopy', {
			enabled : copyMenu.length !== 0 && typeof payload.hash === 'string' && payload.hash !== '',
			submenu : copyMenu,
		}),
	]
	const menu = Menu.buildFromTemplate(template)
	addPerformanceStat(stats, 'buildMS', performance.now() - stepStartedAt)
	stepStartedAt = performance.now()
	menu.popup(ownerWindow)
	addPerformanceStat(stats, 'popupMS', performance.now() - stepStartedAt)
	serveIPC.log.info('performance', [
		`Vault context menu took ${(performance.now() - startedAt).toFixed(1)} ms`,
		`collections=${stats.collectionsMS.toFixed(1)} ms`,
		`detail=${stats.detailMS.toFixed(1)} ms`,
		`submenu=${stats.submenuMS.toFixed(1)} ms`,
		`build=${stats.buildMS.toFixed(1)} ms`,
		`popup=${stats.popupMS.toFixed(1)} ms`,
		`collectionCount=${collections.length}`,
		`hasHash=${(typeof payload.hash === 'string' && payload.hash !== '').toString()}`,
	].join(' '))
})
ipcMain.on('main:dragOut', (event, modID) => {
	const thisMod     = serveIPC.modCollect.modColUUIDToRecord(modID)
	const thisFolder  = serveIPC.modCollect.modColUUIDToFolder(modID)

	event.sender.startDrag({
		file : path.join(thisFolder, path.basename(thisMod.fileDetail.fullPath)),
		icon : serveIPC.windowLib.contextIcons.dragDrop,
	})
})
ipcMain.on('context:mod', async (event, modID, modIDs) => {
	const startedAt = performance.now()
	const stats = {
		buildMS    : 0,
		dependMS   : 0,
		lookupMS   : 0,
		popupMS    : 0,
		requiredMS : 0,
		saveMS     : 0,
		sourceMS   : 0,
	}
	let stepStartedAt = performance.now()
	const thisCollect = modID.split('--')[0]
	const thisMod     = serveIPC.modCollect.modColUUIDToRecord(modID)
	addPerformanceStat(stats, 'lookupMS', performance.now() - stepStartedAt)
	stepStartedAt = performance.now()
	const thisSite    = serveIPC.storeSites.get(thisMod.fileDetail.shortName, '')
	const thisPath    = serveIPC.modCollect.mapDashedToFullPath(modID)
	const isSave      = thisMod.badgeArray.includes('savegame')
	const notMod      = thisMod.badgeArray.includes('notmod')
	const isLog       = thisMod.badgeArray.includes('log')
	addPerformanceStat(stats, 'sourceMS', performance.now() - stepStartedAt)

	const template = [
		funcLib.menu.icon(thisMod.fileDetail.shortName, null, 'mod', { enabled : false }),
		funcLib.menu.sep,
	]

	if ( !isSave && !notMod && !isLog ) {
		template.push(funcLib.menu.iconL10n(
			'context_mod_detail',
			() => { openDetailWindow(modID) },
			'modDetail'
		))
	} else if ( isLog ) {
		template.push(funcLib.menu.iconL10n(
			'button_gamelog__title',
			() => {
				funcLib.gameSet.setGameLog(thisPath)
				serveIPC.windowLib.createNamedWindow('gamelog', { view : 'game' })
			},
			'log'
		))
	} else if ( isSave ) {
		stepStartedAt = performance.now()
		const currentGameVersion = funcLib.prefs.ver()
		const subMenu = [...serveIPC.modCollect.collections]
			.filter((x) => serveIPC.modCollect.versionSame(x, currentGameVersion))
			.map(   (collectKey) => ({
				label : serveIPC.modCollect.mapCollectionToName(collectKey),
				click : () => {
					serveIPC.windowLib.createNamedWindow('save', { collectKey : collectKey })
					setTimeout(() => { saveCompare_read(thisPath, thisMod.fileDetail.isFolder) }, 500)
				},
				icon  : serveIPC.windowLib.contextIcons.collection,
			}))

		template.push(funcLib.menu.iconL10n('check_save_text', null, 'save', { submenu : subMenu }))
		addPerformanceStat(stats, 'saveMS', performance.now() - stepStartedAt)
	}

	template.push(
		funcLib.menu.sep,
		funcLib.menu.iconL10n(
			'open_folder',
			() => { shell.showItemInFolder(thisPath) },
			'openExplorer'
		)
	)

	if ( thisPath.endsWith('.zip') ) {
		template.push(
			funcLib.menu.iconL10n(
				'open_zip',
				() => { shell.openPath(thisPath) },
				'openZip'
			)
		)
	}

	if ( !isSave && !notMod && !isLog && thisPath.endsWith('.zip') ) {
		template.push(
			funcLib.menu.icon(
				'Scan this mod into Vault',
				async () => {
					try {
						sendMainLoading(
							'titles',
							'Scanning Vault',
							`Scanning ${escapeBasicHTML(thisMod.fileDetail.shortName)} into the Vault`,
							''
						)
						sendMainLoading('total', 1)
						sendMainLoading('current', 0)
						const result = await importSingleModToVault(modID)
						sendMainLoading('current', 1)
						serveIPC.windowLib.sendToValidWindow('vault', 'vault:refresh')
						sendMainLoading('hide')
						await requestAppConfirm({
							hideCancel : true,
							message : `Scanned ${result.modName} into the Vault.\n\nCollection: ${result.collectionName}\nVault file: ${result.fileName}`,
							okClass : 'btn-primary',
							okText   : 'OK',
							title    : 'FSG Mod Assistant',
						})
					} catch (err) {
						sendMainLoading('hide')
						await requestAppConfirm({
							hideCancel : true,
							message : `Vault scan failed for ${thisMod.fileDetail.shortName}.\n\n${err.message}`,
							okClass : 'btn-warning',
							okText   : 'OK',
							title    : 'FSG Mod Assistant',
						})
					} finally {
						sendMainLoading('hide')
					}
				},
				'openZip'
			)
		)
	}

	if ( thisMod.modHub.id !== null ) {
		template.push(funcLib.menu.iconL10n(
			'open_hub',
			() => { shell.openExternal(funcLib.general.doModHub(thisMod.modHub.id)) },
			'externalSite'
		))
	}

	stepStartedAt = performance.now()
	const didDepend = Array.isArray(thisMod.modDesc.depend) && thisMod.modDesc.depend.length !== 0
	if ( didDepend ) {
		template.push(
			funcLib.menu.sep,
			{
				icon    : serveIPC.windowLib.contextIcons.depend,
				label   : __('menu_depend_on'),
				submenu : thisMod.modDesc.depend.map((x) => funcLib.menu.doDepReq(x, thisCollect)),
			}
		)
	}
	addPerformanceStat(stats, 'dependMS', performance.now() - stepStartedAt)

	stepStartedAt = performance.now()
	const requireBy = serveIPC.modCollect.getModCollectionFromDashed(modID).requireBy
	if ( Object.hasOwn(requireBy, thisMod.fileDetail.shortName) ) {
		if ( ! didDepend ) { template.push(funcLib.menu.sep) }

		template.push(
			{
				icon    : serveIPC.windowLib.contextIcons.required,
				label   : __('menu_require_by'),
				submenu : requireBy[thisMod.fileDetail.shortName].map((x) => funcLib.menu.doDepReq(x, thisCollect)),
			}
		)
	}
	addPerformanceStat(stats, 'requiredMS', performance.now() - stepStartedAt)

	template.push(
		funcLib.menu.sep,
		funcLib.menu.iconL10n(
			'context_set_website',
			() => { serveIPC.windowLib.sendToWindow('main', 'mods:site', thisMod) },
			'externalSiteSet'
		)
	)

	if ( thisSite !== '' ) {
		template.push(funcLib.menu.iconL10n(
			'context_open_website',
			() => { shell.openExternal(thisSite) },
			'externalSite'
		))
	}

	template.push(
		funcLib.menu.sep,
		funcLib.menu.iconL10n('copy_to_list', () => { sendCopyMoveDelete(event, 'copy', [modID]) }, 'fileCopy'),
		funcLib.menu.iconL10n('move_to_list', () => { sendCopyMoveDelete(event, 'move', [modID]) }, 'fileMove'),
		funcLib.menu.iconL10n('remove_from_list', () => { sendCopyMoveDelete(event, 'delete', [modID]) }, 'fileDelete')
	)

	if ( modIDs.length !== 0 ) {
		template.push(
			funcLib.menu.sep,
			funcLib.menu.iconL10n(
				'copy_selected_to_list',
				() => { sendCopyMoveDelete(event, 'copy', modIDs) },
				'fileCopy'
			),
			funcLib.menu.iconL10n(
				'move_selected_to_list',
				() => { sendCopyMoveDelete(event, 'move', modIDs) },
				'fileMove'
			),
			funcLib.menu.iconL10n(
				'remove_selected_from_list',
				() => { sendCopyMoveDelete(event, 'delete', modIDs) },
				'fileDelete'
			)
		)
	}

	stepStartedAt = performance.now()
	const menu = Menu.buildFromTemplate(template)
	addPerformanceStat(stats, 'buildMS', performance.now() - stepStartedAt)
	stepStartedAt = performance.now()
	menu.popup(BrowserWindow.fromWebContents(event.sender))
	addPerformanceStat(stats, 'popupMS', performance.now() - stepStartedAt)
	serveIPC.log.info('performance', [
		`Main context menu took ${(performance.now() - startedAt).toFixed(1)} ms`,
		`lookup=${stats.lookupMS.toFixed(1)} ms`,
		`source=${stats.sourceMS.toFixed(1)} ms`,
		`save=${stats.saveMS.toFixed(1)} ms`,
		`depend=${stats.dependMS.toFixed(1)} ms`,
		`required=${stats.requiredMS.toFixed(1)} ms`,
		`build=${stats.buildMS.toFixed(1)} ms`,
		`popup=${stats.popupMS.toFixed(1)} ms`,
		`selected=${modIDs.length}`,
		`dependencies=${Array.isArray(thisMod.modDesc.depend) ? thisMod.modDesc.depend.length : 0}`,
		`requiredBy=${Object.hasOwn(requireBy, thisMod.fileDetail.shortName) ? requireBy[thisMod.fileDetail.shortName].length : 0}`,
	].join(' '))
})
ipcMain.on('context:collection', async (event, collection) => {
	const template  = funcLib.menu.page_main_col(collection)
	const collectionName = serveIPC.modCollect.mapCollectionToName(collection) ?? collection

	template.push(
		funcLib.menu.sep,
		funcLib.menu.icon(
			'Scan this collection into Vault',
			async () => {
				let progressTotal = null
				let lastProgressAt = 0
				const progressCallback = (progress) => {
					if ( progress.stage === 'folderScan' ) {
						sendMainLoading('titles', 'Refreshing collection folders', progress.label, '')
						return
					}
					if ( progressTotal !== progress.total ) {
						progressTotal = progress.total
						sendMainLoading('total', progress.total)
					}
					const now = performance.now()
					if ( progress.current === progress.total || now - lastProgressAt > 100 ) {
						lastProgressAt = now
						sendMainLoading('current', progress.current)
					}
				}
				try {
					sendMainLoading(
						'titles',
						'Scanning Vault',
						`Scanning ${escapeBasicHTML(collectionName)} into the Vault`,
						''
					)
					const result = await importCollectionsToVault(progressCallback, collection)
					serveIPC.windowLib.sendToValidWindow('vault', 'vault:refresh')
					const errorText = result.errors.length === 0 ? '' : `\n\n${result.errors.length} item${result.errors.length === 1 ? '' : 's'} could not be added.`
					const skippedText = result.skipReasons === null ? '' : `\nSkipped reasons:\nMissing path: ${result.skipReasons.missingPath}\nFolder: ${result.skipReasons.folder}\nNon-ZIP: ${result.skipReasons.nonZip}\nMissing file: ${result.skipReasons.missingFile}`
					sendMainLoading('hide')
					serveIPC.windowLib.sendToValidWindow('main', 'app:notice', {
						title   : 'Vault scan complete',
						message : `Scanned ${collectionName} into the Vault.\n\nScanned: ${result.scanned}\nUpdated Vault records: ${result.imported}\nSkipped: ${result.skipped}${skippedText}${errorText}`,
						report  : { collection : collectionName, rows : result.report },
					})
				} catch (err) {
					sendMainLoading('hide')
					serveIPC.windowLib.sendToValidWindow('main', 'app:notice', {
						title   : 'Vault scan failed',
						message : `Vault scan failed for ${collectionName}.\n\n${err.message}`,
					})
				} finally {
					sendMainLoading('hide')
				}
			},
			'openZip'
		),
		funcLib.menu.icon(
			'Delete all mods in this collection',
			async () => {
				try {
					await deleteAllCollectionMods(collection, BrowserWindow.fromWebContents(event.sender))
				} catch (err) {
					sendMainLoading('hide')
					serveIPC.windowLib.doDialogBox('main', {
						message : `Delete failed for ${collectionName}.\n\n${err.message}`,
						type    : 'warning',
					})
				}
			},
			'fileDelete'
		)
	)

	const noteMenu = ['username', 'password', 'game_admin', 'website', 'admin', 'server']
		.map(   (x) => [x, serveIPC.storeNote.get(`${collection}.notes_${x}`, null)])
		.filter((x) => x[1] !== null )
		.map(   (x) => (funcLib.menu.icon(
			`${__('context_main_copy')} : ${__(`notes_title_${x[0]}`)}`,
			() => { clipboard.writeText(x[1], 'selection') },
			'copy'
		)))

	if ( noteMenu.length !== 0 ) {
		template.push(funcLib.menu.sep, ...noteMenu)
	}
	
	const menu = Menu.buildFromTemplate(template)
	menu.popup(BrowserWindow.fromWebContents(event.sender))
})
// #endregion


// MARK: game log
ipcMain.handle('gamelog:auto', () => {
	funcLib.gameSet.setGameLog(false)
	return funcLib.gameSet.streamGameLog()
})
ipcMain.handle('gamelog:open', () => {
	return dialog.showOpenDialog(serveIPC.windowLib.win.gamelog, {
		properties  : ['openFile'],
		defaultPath : path.join(funcLib.prefs.basePath(), 'log.txt'),
		filters     : [{ name : 'Log Files', extensions : ['txt'] }],
	}).then((result) => {
		if ( ! result.canceled ) { funcLib.gameSet.setGameLog(result.filePaths[0]) }

		return funcLib.gameSet.streamGameLog()
	}).catch((err) => {
		serveIPC.log.danger('file-folder-chooser', 'Could not read specified file', err)
	})
})
ipcMain.handle('gamelog:get',     () => funcLib.gameSet.streamGameLog())
ipcMain.handle('gamelog:getFile', () => funcLib.prefs.gameLogFile())
ipcMain.handle('gamelog:scanCollection', async (_, payload) => scanGameLogCollectionIssues(payload))
ipcMain.on('gamelog:folder',   () => shell.showItemInFolder(funcLib.prefs.gameLogFile()) )
ipcMain.on('dispatch:gamelog', () => { serveIPC.windowLib.createNamedWindow('gamelog', { view : 'game' }) })
ipcMain.on('dispatch:history', () => { serveIPC.windowLib.createNamedWindow('history') })
ipcMain.on('dispatch:vault', () => {
	serveIPC.windowLib.createNamedWindow('vault')
	attachBackgroundCloseGuard('vault', 'vault:closeBlocked')
})
ipcMain.on('dispatch:vault_update', () => { serveIPC.windowLib.createNamedWindow('vault_update') })
ipcMain.on('dispatch:discover', () => { serveIPC.windowLib.createNamedWindow('discover') })
ipcMain.on('dispatch:modhub_downloader', () => {
	serveIPC.windowLib.createNamedWindow('modhub_downloader')
	setTimeout(() => { attachBackgroundCloseGuard('modhub_downloader', 'modhub-downloader:closeBlocked') }, 250)
})
ipcMain.on('dispatch:backups', () => { serveIPC.windowLib.createNamedWindow('backups') })
ipcMain.on('dispatch:recent_changes', () => { serveIPC.windowLib.createNamedWindow('history', { mode : 'recent' }) })
ipcMain.on('dispatch:manifest', () => { serveIPC.windowLib.createNamedWindow('manifest') })
ipcMain.on('dispatch:mod_management', (event) => {
	const sourceWindow = BrowserWindow.fromWebContents(event.sender)
	if ( sourceWindow !== null && sourceWindow !== serveIPC.windowLib.win.main && !sourceWindow.isDestroyed() ) {
		sourceWindow.close()
	}
	if ( serveIPC.windowLib.isValid('main') ) {
		if ( serveIPC.windowLib.win.main.isMinimized() ) { serveIPC.windowLib.win.main.restore() }
		serveIPC.windowLib.win.main.show()
		serveIPC.windowLib.win.main.focus()
	}
})
ipcMain.on('dispatch:update_candidates', () => { serveIPC.windowLib.createNamedWindow('update') })


// MARK : mini window
ipcMain.on('mini:togglePin', () => { serveIPC.windowLib.toggleAlwaysOnTop('mini'); refreshClientModList() })
ipcMain.on('dispatch:mini',  () => { toggleMiniWindow() })
function toggleMiniWindow () {
	if ( serveIPC.windowLib.isValid('mini') && serveIPC.windowLib.isVisible('mini') ) {
		serveIPC.windowLib.safeClose('mini')
	} else {
		serveIPC.windowLib.createNamedWindow('mini')
		serveIPC.windowLib.toggleAlwaysOnTop('mini', true)
	}
}

// MARK: settings IPC
ipcMain.handle('settings:dev',      () => serveIPC.devControls )
ipcMain.handle('settings:get',      (_, key) => {
	return serveIPC.storeSet.get(key)
})
ipcMain.handle('settings:set',      (_, key, value) => {
	funcLib.prefs.setNamed(key, value)
	return serveIPC.storeSet.get(key)
})
ipcMain.handle('settings:themeList', () => [
	['system', __('theme_name_system')],
	['light',  __('theme_name_light')],
	['dark',   __('theme_name_dark')],
])
ipcMain.handle('settings:verList',  ()       => funcLib.gameSet.verList() )
ipcMain.handle('settings:theme',    ()       => serveIPC.windowLib.themeCurrentColor )
ipcMain.handle('settings:units',    ()       => serveIPC.l10n.currentUnits )
ipcMain.handle('settings:lastGame', ()       => serveIPC.gameSetOverride.xml)
ipcMain.handle('settings:activeCollection', () => serveIPC.gameSetOverride.index )

ipcMain.on('settings:themeChange',  (_, theme) => { serveIPC.windowLib.changeTheme(theme) })
ipcMain.on('settings:resetWindows', () => { serveIPC.windowLib.resetPositions() })
ipcMain.on('settings:clearCache',   () => {
	serveIPC.storeCache.clearAll()
	serveIPC.windowLib.forceFocus('main')
	processModFolders(true)
})
ipcMain.on('settings:clearMalware', () => {
	serveIPC.storeSet.set('suppress_malware', [])
	processModFolders(true)
})
function performanceLogPath() {
	return path.join(app.getPath('userData'), 'assist.log')
}

function latestPerformanceValue(lines, pattern) {
	for ( const line of lines.toReversed() ) {
		const match = line.match(pattern)
		if ( match !== null ) {
			return {
				detail : line.slice(line.indexOf('performance >>') + 15).trim(),
				ms     : Number.parseFloat(match[1]),
			}
		}
	}
	return null
}

function performanceLogSummary() {
	const logPath = performanceLogPath()
	if ( !fs.existsSync(logPath) ) {
		return {
			logPath,
			metrics : {},
			ok      : false,
			recent  : [],
			status  : 'Performance log has not been created yet.',
		}
	}

	const lines = fs.readFileSync(logPath, 'utf8')
		.split(/\r?\n/u)
		.filter((line) => line.includes('performance >>'))
	const recent = lines.slice(-10).map((line) => line.slice(line.indexOf('performance >>') + 15).trim())
	return {
		logPath,
		metrics : {
			mainVisible : latestPerformanceValue(lines, /Main window visible in ([\d.]+) ms/u),
			modFolderScan : latestPerformanceValue(lines, /Mod folder scan took ([\d.]+) ms/u),
			modHubRefresh : latestPerformanceValue(lines, /ModHub refresh completed in ([\d.]+) ms/u),
			rendererUpdate : latestPerformanceValue(lines, /Main renderer updateFromData took ([\d.]+) ms/u),
			vaultBulkCopy : latestPerformanceValue(lines, /Vault bulk copy .* took ([\d.]+) ms/u),
			vaultCopy : latestPerformanceValue(lines, /Vault copy to collection took ([\d.]+) ms/u),
			vaultCopyPreview : latestPerformanceValue(lines, /Vault copy preview took ([\d.]+) ms/u),
			vaultIndex : latestPerformanceValue(lines, /Built Vault index .* in ([\d.]+) ms/u),
		},
		ok     : true,
		recent,
		status : lines.length === 0 ? 'No performance entries were found in the log.' : `Read ${lines.length} performance log entr${lines.length === 1 ? 'y' : 'ies'}.`,
	}
}

ipcMain.handle('settings:performanceSummary', () => performanceLogSummary())
ipcMain.handle('settings:openPerformanceLog', () => shell.openPath(performanceLogPath()))
ipcMain.on('cache:clear', () => {
	serveIPC.storeCache.clearAll()
	serveIPC.windowLib.forceFocus('main')
	processModFolders(true)
})
ipcMain.on('cache:malware', () => {
	serveIPC.storeSet.set('suppress_malware', [])
	processModFolders(true)
})
ipcMain.on('cache:clean', () => {
	const md5Set     = new Set(serveIPC.storeCache.keys)
	
	for ( const collectKey of serveIPC.modCollect.collections ) {
		for ( const thisSum of Array.from(Object.values(serveIPC.modCollect.getModListFromCollection(collectKey)), (mod) => mod.md5Sum).filter((x) => x !== null) ) {
			md5Set.delete(thisSum)
		}
	}

	serveIPC.log.info('cache-cleaner', `Removed ${md5Set.size} stale entries.`)

	for ( const md5 of md5Set ) { delete serveIPC.storeCache.remMod(md5) }

	serveIPC.storeCache.saveFile()

	setTimeout(() => {
		serveIPC.windowLib.sendToValidWindow('main', 'settings:invalidate')
	}, 500)
})
ipcMain.on('settings:prefFile',    (_, version) => { funcLib.prefs.changeFilePath(version, false) })
ipcMain.on('settings:gamePath',    (_, version) => { funcLib.prefs.changeFilePath(version, true) })
ipcMain.handle('settings:clear',   (_, version) => funcLib.prefs.clearVersion(version))
ipcMain.handle('settings:openSetupPath', (_, targetPath) => {
	if ( typeof targetPath !== 'string' || targetPath.trim() === '' || !fs.existsSync(targetPath) ) {
		return 'Path does not exist.'
	}
	return shell.openPath(targetPath)
})

// MARK: setup wizard
ipcMain.handle('wizard:update', () => ({
	folders : [...serveIPC.modFolders],
	gameManagement : setupGameManagementSummary(),
	vault   : setupVaultSummary(),
	wizard  : funcLib.wizard.getSettings(),
}))
ipcMain.handle('wizard:moveVaultFolder', async (event) => {
	try {
		return await moveModLibraryFolder((progress) => {
			if ( !event.sender.isDestroyed() ) { event.sender.send('setup:vaultProgress', progress) }
		}, null, BrowserWindow.fromWebContents(event.sender))
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('wizard:useDefaultVaultFolder', async (event) => {
	try {
		return await moveModLibraryFolder((progress) => {
			if ( !event.sender.isDestroyed() ) { event.sender.send('setup:vaultProgress', progress) }
		}, defaultModLibraryFolder(), BrowserWindow.fromWebContents(event.sender))
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
function setupVaultSummary() {
	const folder = modLibraryFolder()
	const defaultFolder = defaultModLibraryFolder()
	const installedFolder = installedModLibraryFolder()
	return {
		defaultFolder,
		folder,
		isDefault : sameFileSystemPath(folder, defaultFolder),
		installedFolder,
		usingInstalledDefault : sameFileSystemPath(folder, installedFolder) && !sameFileSystemPath(folder, defaultFolder),
	}
}
function setupScanExistingPath(value) {
	return typeof value === 'string' && value.trim() !== '' && fs.existsSync(value)
}

function setupScanApplyPath(version, settingKey, detectedPath) {
	const fullKey = `${settingKey}_${version}`
	const currentPath = serveIPC.storeSet.get(fullKey, '')
	if ( typeof detectedPath !== 'string' || detectedPath === '' ) {
		return { changed : false, currentPath, detectedPath : null }
	}
	if ( setupScanExistingPath(currentPath) ) {
		return { changed : false, currentPath, detectedPath }
	}
	funcLib.prefs.verSet(settingKey, detectedPath, version)
	return { changed : true, currentPath : detectedPath, detectedPath }
}

function setupScanConfigureVersion(version, scan) {
	const gamePath = scan.games[version]?.[0]?.[1] ?? null
	const settingsPath = scan.settings[version]?.[0] ?? null
	const gameResult = setupScanApplyPath(version, 'game_path', gamePath)
	const settingsResult = setupScanApplyPath(version, 'game_settings', settingsPath)
	const configured = setupScanExistingPath(gameResult.currentPath) || setupScanExistingPath(settingsResult.currentPath)
	if ( configured ) { funcLib.prefs.verSet('game_enabled', true, version) }

	return {
		enabled      : configured,
		gameChanged  : gameResult.changed,
		gameFound    : setupScanExistingPath(gameResult.currentPath),
		gamePath     : gameResult.currentPath,
		settingsChanged : settingsResult.changed,
		settingsFound : setupScanExistingPath(settingsResult.currentPath),
		settingsPath  : settingsResult.currentPath,
		version,
	}
}

function setupScanActiveGame(results) {
	const currentVersion = serveIPC.storeSet.get('game_version')
	const currentSettings = serveIPC.storeSet.get(`game_settings_${currentVersion}`, '')
	if ( setupScanExistingPath(currentSettings) ) { return false }

	const newestConfigured = results
		.filter((result) => result.enabled)
		.toSorted((left, right) => right.version - left.version)[0]
	if ( typeof newestConfigured === 'undefined' ) { return false }

	funcLib.prefs.changeGameVersion(newestConfigured.version)
	return true
}

function setupGameManagementSummary() {
	const scan = funcLib.wizard.getSettings()
	const activeVersion = Number.parseInt(serveIPC.storeSet.get('game_version'), 10)
	return [25, 22, 19, 17, 15, 13].map((version) => {
		const gamePath = serveIPC.storeSet.get(`game_path_${version}`, '')
		const settingsPath = serveIPC.storeSet.get(`game_settings_${version}`, '')
		const modInfo = scan.mods.find((item) => item.ver === version)
		const detectedModFolders = [
			modInfo?.baseModFolder,
			...(modInfo?.hasCollections ?? []),
		].filter((item) => typeof item === 'string' && item !== '')
		const detectedGames = (scan.games[version] ?? []).map(([source, detectedPath]) => ({
			isConfigured : detectedPath === gamePath,
			path         : detectedPath,
			source,
		}))
		const configuredModFolder = detectedModFolders.find((folder) => serveIPC.modFolders.has(folder)) ?? ''

		return {
			active       : activeVersion === version,
			configuredModFolder,
			detectedGames,
			detectedModFolders,
			detectedSettings : scan.settings[version] ?? [],
			enabled      : serveIPC.storeSet.get(`game_enabled_${version}`) === true,
			gameFound    : setupScanExistingPath(gamePath),
			gamePath,
			settingsFound : setupScanExistingPath(settingsPath),
			settingsPath,
			trackedModFolders : detectedModFolders.filter((folder) => serveIPC.modFolders.has(folder)),
			version,
		}
	})
}

ipcMain.handle('wizard:scanGames', () => {
	const scan = funcLib.wizard.getSettings()
	const versions = funcLib.gameSet.verList().map(([version]) => Number.parseInt(version, 10))
	const results = versions.map((version) => setupScanConfigureVersion(version, scan))
	const activeChanged = setupScanActiveGame(results)
	funcLib.gameSet.read()
	refreshClientModList()
	serveIPC.windowLib.sendToValidWindow('main', 'settings:invalidate')
	serveIPC.windowLib.sendToValidWindow('setup', 'settings:invalidate')
	return {
		activeChanged,
		results,
		updated : results.filter((result) => result.gameChanged || result.settingsChanged || result.enabled).length,
		wizard  : funcLib.wizard.getSettings(),
	}
})
ipcMain.on('dispatch:wizard', () => { openWizard() })
function openWizard() {
	serveIPC.windowLib.createNamedWindow('setup')
}


// MARK: notes & sites
ipcMain.on('dispatch:notes', (_, key) => { serveIPC.windowLib.createNamedWindow('notes', { collectKey : key }) })
ipcMain.handle('settings:collection:get',   (_, collectKey) => serveIPC.modCollect.renderCollectNotes(collectKey) )
ipcMain.handle('settings:collection:set',   (_, collectKey, key, value) => {
	const cleanValue = ( key === 'notes_version' ) ? parseInt(value) : value

	funcLib.prefs.setOrDelete(serveIPC.storeNote, `${collectKey}.${key}`, cleanValue)
	return serveIPC.modCollect.renderCollectNotes(collectKey)
})

function notifySourceURLChanged(modName, sourceURL) {
	const payload = {
		modName    : normalizeVaultModName(modName),
		sourceInfo : getUpdateSourceInfo(sourceURL),
		sourceURL  : typeof sourceURL === 'string' ? sourceURL.trim() : '',
	}
	serveIPC.windowLib.sendToValidWindow('vault_update', 'settings:sourceChanged', payload)
	serveIPC.windowLib.sendToValidWindow('discover', 'settings:sourceChanged', payload)
	for ( const detailWindow of ['detail19', 'detail22', 'detail25'] ) {
		serveIPC.windowLib.sendToValidWindow(detailWindow, 'settings:sourceChanged', payload)
	}
}

ipcMain.handle('settings:site', (_, mod, site = false) => {
	if ( site !== false ) {
		const cleanSourceURL = typeof site === 'string' ? site.trim() : site
		if ( site === '' || site === null ) {
			serveIPC.storeSites.delete(mod)
		} else {
			serveIPC.storeSites.set(mod, cleanSourceURL)
		}
		invalidateModLibrarySummary()
		notifySourceURLChanged(mod, cleanSourceURL)
		refreshClientModList()
	}
	return serveIPC.storeSites.get(mod, '')
})

function setSavedModSourceURL(modName, sourceURL) {
	const cleanModName = normalizeVaultModName(modName)
	if ( cleanModName === '' ) { throw new Error('Mod name was not recorded for this Vault entry.') }
	const cleanSourceURL = typeof sourceURL === 'string' ? sourceURL.trim() : ''
	if ( cleanSourceURL === '' ) {
		serveIPC.storeSites.delete(cleanModName)
	} else {
		serveIPC.storeSites.set(cleanModName, cleanSourceURL)
	}
	invalidateModLibrarySummary()
	notifySourceURLChanged(cleanModName, cleanSourceURL)
	return {
		modName    : cleanModName,
		ok         : true,
		sourceInfo : getUpdateSourceInfo(cleanSourceURL),
		sourceURL  : cleanSourceURL,
	}
}

const UPDATE_REMOTE_CACHE_MS = 1000 * 60 * 60 * 24
const UPDATE_REMOTE_FAILURE_CACHE_MS = 1000 * 60 * 5
const UPDATE_REMOTE_FETCH_TIMEOUT_MS = 1000 * 12
const UPDATE_REMOTE_CACHE_STORE_KEY = 'remoteUpdateCache'
let updateRemoteStore = null
const updateRemoteCache = new Map()
const updateRemoteInFlight = new Map()
let updateRemoteDiskCache = null
let updateRemoteCacheFlushTimer = null
let updateRemoteCacheDirty = false
let modHubMetadataSnapshot = null
const pendingModHubMetadata = new Map()

function getModHubMetadataSnapshot() {
	modHubMetadataSnapshot ??= serveIPC.storeLibrary.get('modHub', {})
	return modHubMetadataSnapshot
}

function flushUpdateMetadataCache() {
	clearTimeout(updateRemoteCacheFlushTimer)
	updateRemoteCacheFlushTimer = null
	const updates = Object.fromEntries([...pendingModHubMetadata].map(([id, metadata]) => [`modHub.${id}`, metadata]))
	if ( Object.keys(updates).length === 0 && !updateRemoteCacheDirty ) { return }
	const startedAt = performance.now()
	try {
		if ( Object.keys(updates).length !== 0 ) { serveIPC.storeLibrary.set(updates) }
		serveIPC.log.info('performance', `Vault update check cache flush took ${(performance.now() - startedAt).toFixed(1)} ms metadataRecords=${pendingModHubMetadata.size}`)
		pendingModHubMetadata.clear()
		if ( updateRemoteCacheDirty ) {
			getUpdateRemoteStore().set(UPDATE_REMOTE_CACHE_STORE_KEY, updateRemoteDiskCache)
		}
		updateRemoteCacheDirty = false
	} catch (err) {
		serveIPC.log.warning('mod-vault', `Unable to save update metadata cache: ${err.message}`)
	}
}

function getUpdateRemoteStore() {
	updateRemoteStore ??= new Store({ name : 'remote_update_cache', clearInvalidConfig : true })
	return updateRemoteStore
}

function scheduleUpdateRemoteCacheFlush(delay = 2000) {
	clearTimeout(updateRemoteCacheFlushTimer)
	updateRemoteCacheFlushTimer = setTimeout(() => {
		if ( exclusiveVaultImport ) { scheduleUpdateRemoteCacheFlush(); return }
		if ( updateRemoteInFlight.size !== 0 ) { scheduleUpdateRemoteCacheFlush(); return }
		const idleDelay = mainRendererIdleDelay()
		if ( idleDelay > 0 ) {
			serveIPC.log.info('performance', `Vault update check cache flush deferred; renderer active wait=${idleDelay.toFixed(0)} ms`)
			scheduleUpdateRemoteCacheFlush(Math.max(2500, idleDelay))
			return
		}
		flushUpdateMetadataCache()
	}, delay)
	updateRemoteCacheFlushTimer.unref?.()
}

function setUpdateRemoteCacheRecord(key, result) {
	const checkedAt = Date.now()
	const record = { checkedAt, expiresAt : checkedAt + (result?.ok === true ? UPDATE_REMOTE_CACHE_MS : UPDATE_REMOTE_FAILURE_CACHE_MS), result }
	updateRemoteCache.set(key, record)
	updateRemoteDiskCache[key] = record
	updateRemoteCacheDirty = true
	scheduleUpdateRemoteCacheFlush()
}

function getUpdateRemoteCacheRecord(key) {
	const cachedMemory = updateRemoteCache.get(key)
	if ( typeof cachedMemory !== 'undefined' ) { return cachedMemory }

	const cachedDisk = updateRemoteDiskCache[key]
	if ( typeof cachedDisk === 'object' && cachedDisk !== null ) {
		updateRemoteCache.set(key, cachedDisk)
		return cachedDisk
	}
	return undefined
}

async function fetchWithTimeout(url, options = {}, consume = null) {
	const diagnostics = remoteCheckDiagnostics.getStore()
	const startedAt = performance.now()
	if ( diagnostics ) { diagnostics.requests++ }
	const controller = new AbortController()
	const timeout = setTimeout(() => { controller.abort() }, UPDATE_REMOTE_FETCH_TIMEOUT_MS)
	timeout.unref?.()
	try {
		const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal
		const response = await fetch(url, { ...options, signal })
		if ( diagnostics && !response.ok ) { diagnostics.httpErrors++ }
		if ( diagnostics && [403, 429].includes(response.status) ) { diagnostics.http403or429++ }
		return consume === null ? response : await consume(response)
	} catch (err) {
		if ( err.name === 'AbortError' ) {
			if ( diagnostics ) { diagnostics.requestTimeouts++ }
			throw new Error(`Request timed out after ${Math.round(UPDATE_REMOTE_FETCH_TIMEOUT_MS / 1000)} seconds`)
		}
		throw err
	} finally {
		if ( diagnostics ) { diagnostics.requestMS += performance.now() - startedAt }
		clearTimeout(timeout)
	}
}

async function measuredRemoteUpdate(key, force, lookup) {
	const startedAt = performance.now()
	const diagnostics = { cache : 'fresh', requests : 0, requestMS : 0, requestTimeouts : 0, httpErrors : 0, http403or429 : 0 }
	try {
		const result = await remoteCheckDiagnostics.run(diagnostics, () => cachedRemoteUpdate(key, force, lookup, diagnostics))
		return { ...result, checkDiagnostics : { ...diagnostics, durationMS : performance.now() - startedAt } }
	} catch (err) {
		return { ok : false, error : err.message, checkDiagnostics : { ...diagnostics, durationMS : performance.now() - startedAt } }
	}
}

async function cachedRemoteUpdate(key, force, lookup, diagnostics = null) {
	if ( updateRemoteDiskCache === null ) {
		const saved = getUpdateRemoteStore().get(UPDATE_REMOTE_CACHE_STORE_KEY)
		if ( saved && typeof saved === 'object' && !Array.isArray(saved) ) {
			updateRemoteDiskCache = saved
		} else {
			const data = await loadVaultStartupData()
			updateRemoteDiskCache ??= data.remoteUpdateCache
		}
	}
	const cached = getUpdateRemoteCacheRecord(key)
	const failureFresh = cached?.result?.ok === true || (Number.isFinite(cached?.checkedAt) && Date.now() - cached.checkedAt < UPDATE_REMOTE_FAILURE_CACHE_MS)
	if ( !force && typeof cached !== 'undefined' && cached.expiresAt > Date.now() && failureFresh ) {
		if ( diagnostics !== null ) { diagnostics.cache = 'hit' }
		return cached.result
	}
	if ( !force && updateRemoteInFlight.has(key) ) {
		if ( diagnostics !== null ) { diagnostics.cache = 'shared' }
		return updateRemoteInFlight.get(key)
	}

	const lookupPromise = lookup().then((result) => {
		setUpdateRemoteCacheRecord(key, result)
		return result
	}).finally(() => {
		updateRemoteInFlight.delete(key)
	})
	updateRemoteInFlight.set(key, lookupPromise)
	return lookupPromise
}

ipcMain.handle('settings:site:githubLatest', async (_, sourceURL, force = false) =>
	measuredRemoteUpdate(`github:v2:${sourceURL}`, force, () => getGitHubLatestUpdate(sourceURL)))
ipcMain.handle('update:itchLatest', async (_, sourceURL, modName, force = false) => {
	const projectURL = itchProjectURL(sourceURL)
	if ( projectURL === null || typeof modName !== 'string' || ! /^[a-z\d_-]{1,200}$/iu.test(modName) ) {
		return { error : 'The saved link or mod name is outside the supported itch.io download format.', ok : false, source : 'itch' }
	}
	return measuredRemoteUpdate(`itch:v5:${projectURL}:${modName.toLowerCase()}`, force === true,
		() => checkItchUpdate(projectURL, modName, fetchWithTimeout))
})
ipcMain.handle('settings:site:modHubLatest', async (_, modHubID, force = false) =>
	measuredRemoteUpdate(`modhub:${modHubID}`, force, () => getModHubLatestUpdate(modHubID, force)))
ipcMain.handle('vault:updateModHubCatalogue', (_, modHubIDs = []) => {
	const cachePaths = [funcLib.modHub.path_22, funcLib.modHub.path_25]
	const cacheTimes = cachePaths.map((cachePath) => {
		if ( typeof cachePath !== 'string' || !fs.existsSync(cachePath) ) { return null }
		try { return fs.statSync(cachePath).mtimeMs } catch { return null }
	})
	const fresh = cacheTimes.every((modifiedAt) => Number.isFinite(modifiedAt)) &&
		Math.min(...cacheTimes) >= Date.now() - (7 * 60 * 60 * 1000)
	const versions = {}
	const pageVersions = {}
	const categories = {}
	for ( const rawID of Array.isArray(modHubIDs) ? modHubIDs : [] ) {
		const modHubID = Number(rawID)
		if ( !Number.isSafeInteger(modHubID) || modHubID <= 0 ) { continue }
		const version = serveIPC.modCollect.modHubVersionModHubId(modHubID)
		if ( typeof version === 'string' && version.trim() !== '' ) { versions[modHubID] = version.trim() }
		const metadata = getCachedModHubMetadata(modHubID)
		if ( metadata?.ok === true && typeof metadata.version === 'string' && metadata.version.trim() !== '' ) {
			pageVersions[modHubID] = metadata.version.trim()
		}
		if ( typeof metadata?.category === 'string' && metadata.category.trim() !== '' ) { categories[modHubID] = metadata.category.trim() }
	}
	return { categories, fresh, pageVersions, versions }
})
ipcMain.handle('settings:site:sourceInfo', (_, sourceURL) => getUpdateSourceInfo(sourceURL))
ipcMain.handle('vault:updateCheckPerformance', (_, payload = {}) => {
	const durationMS = Number.isFinite(payload.durationMS) ? payload.durationMS.toFixed(1) : '0.0'
	const groups = Number.isFinite(payload.groups) ? payload.groups.toString() : '0'
	const candidates = Number.isFinite(payload.candidates) ? payload.candidates.toString() : '0'
	const skipped = Number.isFinite(payload.skipped) ? payload.skipped.toString() : '0'
	const force = payload.force === true
	serveIPC.log.info('performance', `Vault update check took ${durationMS} ms groups=${groups} candidates=${candidates} skipped=${skipped} force=${force.toString()}`)
	for ( const source of ['modhub', 'github', 'itch'] ) {
		const stats = payload.sources?.[source]
		if ( !stats ) { continue }
		const fields = Object.entries(stats).filter(([, value]) => Number.isFinite(value)).map(([key, value]) => `${key}=${value.toFixed(1)}`).join(' ')
		serveIPC.log.info('performance', `Vault update check source=${source} ${fields}`)
	}
	return { ok : true }
})

async function getGitHubLatestUpdate(sourceURL) {
	const repoInfo = getGitHubRepoInfo(sourceURL)
	if ( repoInfo === null ) {
		return { ok : false, error : 'invalid_github_url' }
	}

	const headers = {
		Accept        : 'application/vnd.github+json',
		'User-Agent' : 'FS-Mod-Assistant',
	}

	try {
		const resolvedRepo = await getGitHubResolvedRepo(repoInfo, headers)
		const releaseResult = await getGitHubReleaseResult(resolvedRepo, headers)
		if ( releaseResult !== null ) { return releaseResult }

		const stableReleaseResult = await getGitHubStableReleaseResult(resolvedRepo)
		if ( stableReleaseResult !== null ) { return stableReleaseResult }

		const listedReleaseResult = await getGitHubListedReleaseResult(resolvedRepo, headers)
		if ( listedReleaseResult !== null ) { return listedReleaseResult }

		return { ok : false, error : 'no_release_or_tag', url : resolvedRepo.htmlURL }
	} catch (err) {
		return { ok : false, error : err.message, url : repoInfo.htmlURL }
	}
}

async function getGitHubReleaseResult(resolvedRepo, headers) {
	const releaseURL      = `https://api.github.com/repos/${resolvedRepo.owner}/${resolvedRepo.repo}/releases/latest`
	const releaseResponse = await fetchWithTimeout(releaseURL, { headers })
	if ( !releaseResponse.ok ) { return null }

	const release  = await releaseResponse.json()
	const zipAsset = getGitHubReleaseZipAsset(release) ?? await getGitHubRepoZipAsset(resolvedRepo, headers)
	return {
		assetName      : zipAsset?.name ?? null,
		downloadSource : zipAsset?.downloadSource ?? null,
		downloadURL    : zipAsset?.browser_download_url ?? zipAsset?.download_url ?? null,
		hasDownload    : zipAsset !== null,
		ok             : true,
		source         : 'release',
		url            : release.html_url || resolvedRepo.htmlURL,
		version        : release.tag_name || release.name || '',
	}
}

async function getGitHubStableReleaseResult(resolvedRepo) {
	const releaseURL       = await getGitHubStableReleaseURL(resolvedRepo)
	const releaseMatch     = releaseURL.match(/\/releases\/tag\/([^#/?]+)/)
	if ( releaseMatch === null ) { return null }

	const stableTag = decodeURIComponent(releaseMatch[1])
	if ( isGitHubPrereleaseTag(stableTag) ) { return null }

	const releaseRepo = getGitHubRepoInfo(releaseURL) ?? resolvedRepo
	const zipAsset = await getGitHubStableReleaseNamedZipAsset(releaseRepo, stableTag)
	if ( zipAsset === null ) { return null }

	return {
		assetName      : zipAsset?.name ?? null,
		downloadSource : zipAsset?.downloadSource ?? null,
		downloadURL    : zipAsset.download_url,
		hasDownload    : zipAsset !== null,
		ok             : true,
		source         : 'release',
		url            : `${releaseRepo.htmlURL}/releases/tag/${stableTag}`,
		version        : stableTag,
	}
}

async function getGitHubStableReleaseURL(resolvedRepo) {
	return getGitHubStableReleaseRedirectURL(`${resolvedRepo.htmlURL}/releases/latest`, 0)
}

async function getGitHubStableReleaseRedirectURL(latestReleaseURL, redirectCount) {
	if ( redirectCount >= 5 ) { return latestReleaseURL }

	const releaseResponse = await fetchWithTimeout(latestReleaseURL, { method : 'HEAD', redirect : 'manual' })
	const redirectURL = releaseResponse.headers.get('location')

	if ( redirectURL === null ) { return releaseResponse.url }

	const nextURL = new URL(redirectURL, latestReleaseURL).toString()
	if ( nextURL.includes('/releases/tag/') ) { return nextURL }
	return getGitHubStableReleaseRedirectURL(nextURL, redirectCount + 1)
}

function getGitHubReleaseZipAsset(release) {
	if ( !Array.isArray(release.assets) ) { return null }
	const zipAsset = release.assets.find((asset) => {
		if ( typeof asset?.name !== 'string' ) { return false }
		if ( typeof asset?.browser_download_url !== 'string' ) { return false }
		return asset.name.toLowerCase().endsWith('.zip')
	}) ?? null
	if ( zipAsset !== null ) { zipAsset.downloadSource = 'releaseAsset' }
	return zipAsset
}

async function getGitHubRepoZipAsset(repoInfo, headers) {
	const contentsURL      = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}/contents?ref=${repoInfo.defaultBranch}`
	const contentsResponse = await fetchWithTimeout(contentsURL, { headers })
	if ( !contentsResponse.ok ) { return getGitHubRepoNamedZipAsset(repoInfo) }

	const contents = await contentsResponse.json()
	if ( !Array.isArray(contents) ) { return getGitHubRepoNamedZipAsset(repoInfo) }

	const zipFiles = contents.filter((item) => {
		if ( item?.type !== 'file' ) { return false }
		if ( typeof item?.name !== 'string' ) { return false }
		if ( typeof item?.download_url !== 'string' ) { return false }
		return item.name.toLowerCase().endsWith('.zip')
	})

	if ( zipFiles.length === 0 ) { return getGitHubRepoNamedZipAsset(repoInfo) }

	const repoName = repoInfo.repo.toLowerCase()
	const zipAsset = zipFiles.find((item) => {
		const itemName = item.name.toLowerCase()
		return itemName === `${repoName}.zip` || itemName.includes(repoName)
	}) ?? zipFiles[0]

	return {
		downloadSource : 'repositoryFile',
		download_url   : zipAsset.download_url,
		name           : zipAsset.name,
	}
}

async function getGitHubListedReleaseResult(resolvedRepo, headers) {
	const releasesURL      = `https://api.github.com/repos/${resolvedRepo.owner}/${resolvedRepo.repo}/releases?per_page=20`
	const releasesResponse = await fetchWithTimeout(releasesURL, { headers })
	if ( !releasesResponse.ok ) { return null }

	const releases = await releasesResponse.json()
	if ( !Array.isArray(releases) ) { return null }

	const release = releases.find((candidate) =>
		candidate !== null &&
		candidate.draft !== true &&
		(typeof candidate.tag_name === 'string' || typeof candidate.name === 'string')
	) ?? null
	if ( release === null ) { return null }

	const zipAsset = getGitHubReleaseZipAsset(release) ?? await getGitHubRepoZipAsset(resolvedRepo, headers)
	return {
		assetName      : zipAsset?.name ?? null,
		downloadSource : zipAsset?.downloadSource ?? null,
		downloadURL    : zipAsset?.browser_download_url ?? zipAsset?.download_url ?? null,
		hasDownload    : zipAsset !== null,
		ok             : true,
		source         : release.prerelease === true ? 'prerelease' : 'release',
		url            : release.html_url || resolvedRepo.htmlURL,
		version        : release.tag_name || release.name || '',
	}
}

async function getGitHubRepoNamedZipAsset(repoInfo) {
	const fileName = `${repoInfo.repo}.zip`
	const branches = [...new Set([repoInfo.defaultBranch, 'main', 'master'].filter((branch) => typeof branch === 'string' && branch !== ''))]

	const candidates = await Promise.all(branches.map(async (branch) => {
		const downloadURL = `https://raw.githubusercontent.com/${repoInfo.owner}/${repoInfo.repo}/${branch}/${fileName}`
		try {
			const response = await fetchWithTimeout(downloadURL, { method : 'HEAD' })
			if ( response.ok ) {
				return {
					downloadSource : 'repositoryFile',
					download_url   : downloadURL,
					name           : fileName,
				}
			}
		} catch {
			return null
		}
		return null
	}))

	return candidates.find((candidate) => candidate !== null) ?? null
}

async function getGitHubStableReleaseNamedZipAsset(repoInfo, stableTag) {
	const fileName = `${repoInfo.repo}.zip`
	const downloadURL = `${repoInfo.htmlURL}/releases/download/${stableTag}/${fileName}`
	try {
		const response = await fetchWithTimeout(downloadURL, { method : 'HEAD' })
		if ( response.ok ) {
			return {
				downloadSource : 'releaseAsset',
				download_url   : downloadURL,
				name           : fileName,
			}
		}
	} catch {
		return null
	}
	return null
}

function isGitHubPrereleaseTag(tagName) {
	return /(?:^|[.-])(?:alpha|beta|dev|preview|pre|rc)(?:[.-]|\d|$)/i.test(tagName)
}

function decodeHTMLEntities(value) {
	return (value ?? '')
		.toString()
		.replaceAll('&amp;', '&')
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&quot;', '"')
		.replaceAll('&#039;', '\'')
		.replaceAll('&nbsp;', ' ')
}

function uniqueCleanArray(values) {
	return [...new Set(values.filter((value) => typeof value === 'string' && value !== ''))]
}

// Downloads occasionally arrive with a temporary timestamp prepended to the
// filename.  That name must never become part of the Vault identity, otherwise
// the same mod is shown as two separate entries after an update.
function normalizeVaultModName(value) {
	if (typeof value !== 'string') { return '' }
	const baseName = path.parse(path.basename(value.trim())).name
	return baseName.replace(/^(?:\d{10,}-)+(?=FS(?:19|22|25)_)/iu, '')
}

function normalizedVaultModNames(values) {
	const sourceValues = Array.isArray(values) ? values : [values]
	return uniqueCleanArray(sourceValues.map((value) => normalizeVaultModName(value)).filter((value) => value !== ''))
}

function normalizeModHubLookupName(value) {
	return typeof value === 'string' ? value.trim().replace(/\.zip$/iu, '').toLocaleLowerCase() : ''
}

function uniqueCleanNumberArray(values) {
	return [...new Set(values.filter((value) => Number.isFinite(value)))]
}

function versionParts(version) {
	const parts = version.replace(/^v/iu, '').split(/\D+/u).filter((part) => part !== '').map((part) => Number.parseInt(part, 10))
	while ( parts.length > 1 && parts.at(-1) === 0 ) { parts.pop() }
	return parts
}

function compareModVersions(localVersion, remoteVersion) {
	if ( typeof localVersion !== 'string' || typeof remoteVersion !== 'string' ) { return Number.NaN }
	const localParts = versionParts(localVersion)
	const remoteParts = versionParts(remoteVersion)
	if ( localParts.length === 0 || remoteParts.length === 0 ) { return Number.NaN }

	for ( let index = 0; index < Math.max(localParts.length, remoteParts.length); index++ ) {
		const localPart = localParts[index] ?? 0
		const remotePart = remoteParts[index] ?? 0
		if ( localPart < remotePart ) { return -1 }
		if ( localPart > remotePart ) { return 1 }
	}
	return 0
}

function newestKnownVersion(versions) {
	return safeModArray(versions).toSorted((left, right) => {
		const comparison = compareModVersions(left, right)
		return Number.isNaN(comparison) ? left.localeCompare(right) : comparison
	}).at(-1) ?? null
}

function modHubSavedIDsByNormalizedName(records) {
	const savedIDsByName = new Map()
	for ( const record of Object.values(records) ) {
		for ( const name of [record?.fileName, ...(record?.modNames ?? [])] ) {
			const normalizedName = normalizeModHubLookupName(name)
			if ( normalizedName === '' ) { continue }
			if ( !savedIDsByName.has(normalizedName) ) { savedIDsByName.set(normalizedName, new Set()) }
			for ( const modHubID of safeModArray(record?.modHubIDs) ) {
				savedIDsByName.get(normalizedName).add(modHubID)
			}
		}
	}
	return savedIDsByName
}

// eslint-disable-next-line complexity
function modHubStateForLibraryRecord(record, savedIDsByNormalizedName = null, cachedModHubMetadata = null) {
	const modNames = safeModArray(record?.modNames)
	const storedID = safeModArray(record?.modHubIDs).at(0) ?? null
	const nameMatch = storedID === null ?
		(modNames
			.map((modName) => serveIPC.modCollect.modHubMatchShortName(modName, savedIDsByNormalizedName))
			.find((match) => match.id !== null) ?? null) :
		null
	const modHubID = nameMatch?.id ?? storedID
	const localVersion = newestKnownVersion(record?.versions)
	const cachedMetadata = modHubID === null ? null : getCachedModHubMetadata(modHubID, cachedModHubMetadata)
	const officialPageVersion = cachedMetadata?.version
	const catalogueVersion = modHubID === null ? null : serveIPC.modCollect.modHubVersionModHubId(modHubID)
	const latestVersion = modHubPageUnavailable(cachedMetadata) ?
		null :
		(typeof officialPageVersion === 'string' && officialPageVersion !== '' ? officialPageVersion : catalogueVersion)
	const comparison = compareModVersions(localVersion, latestVersion)
	let status = 'unmatched'

	if ( modHubID !== null && latestVersion === null ) {
		status = 'version-unknown'
	} else if ( modHubID !== null && Number.isNaN(comparison) ) {
		status = 'comparison-unknown'
	} else if ( comparison < 0 ) {
		status = 'update-available'
	} else if ( comparison === 0 ) {
		status = 'current'
	} else if ( comparison > 0 ) {
		status = 'local-newer'
	}

	return {
		confidence    : nameMatch?.confidence ?? (storedID === null ? 'none' : 'stored'),
		id            : modHubID,
		latestVersion,
		localVersion,
		method        : nameMatch?.method ?? (storedID === null ? 'unmatched' : 'stored-id'),
		status,
		url           : modHubID === null ? null : funcLib.general.doModHub(modHubID),
	}
}

function safeModArray(value) {
	return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry !== '') : []
}

function safePreviewImage(value) {
	if ( typeof value !== 'string' || value === '' ) { return null }
	if ( value.startsWith('data:') ) { return value.replace(/^(data:[^,]+,)\s*/u, '$1') }
	if ( value.startsWith('$data') ) { return value }
	const compactValue = value.replaceAll(/\s/gu, '')
	if ( compactValue.length > 100 && /^[A-Za-z0-9+/]+=*$/u.test(compactValue) ) {
		return `data:image/png;base64,${compactValue}`
	}
	return null
}

function safeRemoteImageURL(value) {
	if ( typeof value !== 'string' || value.trim() === '' ) { return null }
	try {
		const url = new URL(decodeHTMLEntities(value.trim()), 'https://www.farming-simulator.com/')
		if ( url.protocol !== 'https:' ) { return null }
		if ( !/\.(?:jpe?g|png|webp)(?:$|\?)/iu.test(url.toString()) ) { return null }
		return url.toString()
	} catch {
		return null
	}
}

function mergeModHubScreenshots(screenshotLists, limit = 24) {
	const screenshots = []
	const seenImages = new Set()

	for ( const screenshot of screenshotLists.flat()) {
		const url = safeRemoteImageURL(screenshot?.url ?? screenshot)
		if ( url === null || seenImages.has(url) ) { continue }
		seenImages.add(url)
		screenshots.push({
			name : typeof screenshot?.name === 'string' && screenshot.name !== '' ? screenshot.name : 'ModHub screenshot',
			url,
		})
		if ( screenshots.length >= limit ) { break }
	}

	return screenshots
}

function mergeStoreItemPreviews(previewLists, limit = 12) {
	const previews = []
	const seenImages = new Set()

	for ( const preview of previewLists.flat()) {
		const icon = safePreviewImage(preview?.icon)
		if ( icon === null || seenImages.has(icon) ) { continue }
		seenImages.add(icon)
		previews.push({
			icon,
			name : typeof preview?.name === 'string' ? preview.name : '',
		})
		if ( previews.length >= limit ) { break }
	}

	return previews
}

function addStoreItemPreview(previews, seenImages, includeDetail, item, itemKey = '', limit = 12) {
	if ( previews.length >= limit || typeof item !== 'object' || item === null ) { return }

	const iconCandidates = [
		item.icon,
		item.iconFile,
		item.iconBase,
		item.iconOrig,
		includeDetail?.icon?.[item.icon],
		includeDetail?.icon?.[item.iconFile],
		includeDetail?.icon?.[item.iconOrig],
		includeDetail?.icon?.[itemKey],
	]
	const icon = iconCandidates.map((candidate) => safePreviewImage(candidate)).find((candidate) => candidate !== null) ?? null
	if ( icon === null || seenImages.has(icon) ) { return }

	seenImages.add(icon)
	previews.push({
		icon,
		name : typeof item.name === 'string' ? item.name : itemKey,
	})
}

function storeItemPreviewsFromIncludeDetail(includeDetail, limit = 12) {
	const previews = []
	const seenImages = new Set()
	if ( typeof includeDetail !== 'object' || includeDetail === null ) { return previews }

	for ( const [itemKey, item] of Object.entries(includeDetail.items ?? {})) {
		addStoreItemPreview(previews, seenImages, includeDetail, item, itemKey, limit)
	}
	for ( const [itemKey, item] of Object.entries(includeDetail.vehicles ?? {})) {
		addStoreItemPreview(previews, seenImages, includeDetail, item, itemKey, limit)
	}
	for ( const [itemKey, item] of Object.entries(includeDetail.placeables ?? {})) {
		addStoreItemPreview(previews, seenImages, includeDetail, item, itemKey, limit)
	}
	for ( const [itemKey, icon] of Object.entries(includeDetail.icon ?? {})) {
		addStoreItemPreview(previews, seenImages, includeDetail, { icon, name : itemKey }, itemKey, limit)
	}

	return previews
}

function finiteNumber(value) {
	if ( typeof value === 'number' && Number.isFinite(value) ) { return value }
	if ( typeof value !== 'string' ) { return null }
	const cleanValue = value.replaceAll(',', '').trim()
	if ( cleanValue === '' ) { return null }
	const parsedValue = Number.parseFloat(cleanValue)
	return Number.isFinite(parsedValue) ? parsedValue : null
}

function numbersFromValue(value, depth = 0) {
	if ( depth > 4 || value === null || typeof value === 'undefined' ) { return [] }
	const directNumber = finiteNumber(value)
	if ( directNumber !== null ) { return [directNumber] }
	if ( Array.isArray(value) ) { return value.flatMap((entry) => numbersFromValue(entry, depth + 1)) }
	if ( typeof value === 'object' ) { return Object.values(value).flatMap((entry) => numbersFromValue(entry, depth + 1)) }
	return []
}

function mergeNumericRange(existingMin, existingMax, values) {
	const cleanValues = values.filter((value) => Number.isFinite(value) && value > 0)
	if ( cleanValues.length === 0 ) { return [existingMin ?? null, existingMax ?? null] }
	const incomingMin = Math.min(...cleanValues)
	const incomingMax = Math.max(...cleanValues)
	return [
		Number.isFinite(existingMin) ? Math.min(existingMin, incomingMin) : incomingMin,
		Number.isFinite(existingMax) ? Math.max(existingMax, incomingMax) : incomingMax,
	]
}

function storeItemsFromIncludeDetail(includeDetail) {
	if ( typeof includeDetail !== 'object' || includeDetail === null ) { return [] }
	return [
		...Object.entries(includeDetail.items ?? {}).map(([itemKey, item]) => ({ item, itemKey, masterType : item?.masterType ?? 'item' })),
		...Object.entries(includeDetail.vehicles ?? {}).map(([itemKey, item]) => ({ item, itemKey, masterType : item?.masterType ?? 'vehicle' })),
		...Object.entries(includeDetail.placeables ?? {}).map(([itemKey, item]) => ({ item, itemKey, masterType : item?.masterType ?? 'placeable' })),
	].filter(({ item }) => typeof item === 'object' && item !== null)
}

function cleanStoreItemTypeLabel(value) {
	if ( typeof value !== 'string' ) { return '' }
	const cleanValue = value.trim()
	if ( cleanValue === '' || /^\$?l10n_/iu.test(cleanValue) ) { return '' }
	return cleanValue
}

function itemTypeLabel(item, fallbackType = '') {
	return [
		item?.sorting?.typeName,
		item?.sorting?.typeDescription,
		item?.type,
		item?.typeDesc,
		item?.sorting?.category,
		item?.category,
		item?.masterType,
		fallbackType,
	].map((value) => cleanStoreItemTypeLabel(value)).find((value) => value !== '') ?? ''
}

function itemHorsepowerValues(item) {
	const configuredHorsepower = (item?.motor?.motors ?? []).flatMap((motor) => {
		const curveValues = numbersFromValue((motor?.horsePower ?? []).map((point) => point?.value))
		return curveValues.length === 0 ? [] : [Math.max(...curveValues)]
	})
	const candidates = [
		item?.horsepower,
		item?.hp,
		item?.power,
		item?.maxPower,
		item?.minPower,
		item?.needPower,
		item?.neededPower,
		item?.motorInfo?.hp,
		item?.specs?.specs?.power,
		configuredHorsepower,
	]
	return uniqueCleanNumberArray(numbersFromValue(candidates).filter((value) => value > 0 && value < 5000))
}

function itemPriceValues(item) {
	return uniqueCleanNumberArray(numbersFromValue([
		item?.price,
		item?.specs?.price,
	]).filter((value) => value > 0))
}

function equipmentSpecsFromIncludeDetail(includeDetail) {
	const metadata = {
		fillLevelMax  : null,
		horsepowerMax : null,
		horsepowerMin : null,
		priceMax      : null,
		priceMin      : null,
		speedLimitMax : null,
		weightMax     : null,
	}
	const itemBrands = []
	const itemCategories = []
	const storeItemTypes = []

	for ( const { item, masterType } of storeItemsFromIncludeDetail(includeDetail) ) {
		itemBrands.push(item.brand, item?.sorting?.brand)
		itemCategories.push(item.category, item?.sorting?.category)
		storeItemTypes.push(itemTypeLabel(item, masterType))

		const [priceMin, priceMax] = mergeNumericRange(metadata.priceMin, metadata.priceMax, itemPriceValues(item))
		metadata.priceMin = priceMin
		metadata.priceMax = priceMax

		const [horsepowerMin, horsepowerMax] = mergeNumericRange(metadata.horsepowerMin, metadata.horsepowerMax, itemHorsepowerValues(item))
		metadata.horsepowerMin = horsepowerMin
		metadata.horsepowerMax = horsepowerMax

		const [, speedLimitMax] = mergeNumericRange(null, metadata.speedLimitMax, numbersFromValue([
			item.speedLimit,
			item?.specs?.specs?.maxSpeed,
			(item?.motor?.motors ?? []).map((motor) => motor?.maxSpeed),
		]).filter((value) => value > 0 && value < 300))
		metadata.speedLimitMax = speedLimitMax
		const [, fillLevelMax] = mergeNumericRange(null, metadata.fillLevelMax, numbersFromValue([
			item.fillLevel,
			item?.fillSpray?.fillLevel,
		]).filter((value) => value > 0))
		metadata.fillLevelMax = fillLevelMax
		const [, weightMax] = mergeNumericRange(null, metadata.weightMax, numbersFromValue([
			item.weight,
			item?.specs?.weight,
		]).filter((value) => value > 0))
		metadata.weightMax = weightMax
	}

	return {
		equipmentSpecs : metadata,
		itemBrands     : uniqueCleanArray(itemBrands),
		itemCategories : uniqueCleanArray(itemCategories),
		storeItemTypes : uniqueCleanArray(storeItemTypes.map((value) => cleanStoreItemTypeLabel(value))),
	}
}

function storeItemVaultMetadataForMod(modRecord, includeDetail = null) {
	const storeItems = Number.parseInt(modRecord?.modDesc?.storeItems ?? 0, 10) || 0
	if ( storeItems === 0 || typeof modRecord?.fileDetail?.fullPath !== 'string' ) {
		return { equipmentSpecs : {}, itemBrands : [], itemCategories : [], storeItemPreviews : [], storeItemTypes : [] }
	}
	if ( typeof includeDetail === 'object' && includeDetail !== null ) {
		return {
			...equipmentSpecsFromIncludeDetail(includeDetail),
			storeItemPreviews : storeItemPreviewsFromIncludeDetail(includeDetail),
		}
	}

	try {
		const detailRecord = JSON.parse(parseModLastPass(modRecord.fileDetail.fullPath))
		const parsedIncludeDetail = detailRecord.includeDetail
		return {
			...equipmentSpecsFromIncludeDetail(parsedIncludeDetail),
			storeItemPreviews : storeItemPreviewsFromIncludeDetail(parsedIncludeDetail),
		}
	} catch (err) {
		serveIPC.log.warning('mod-vault', `Could not read store item metadata for ${modRecord.fileDetail.shortName}`, err.message)
		return { equipmentSpecs : {}, itemBrands : [], itemCategories : [], storeItemPreviews : [], storeItemTypes : [] }
	}
}

function detectVaultModTypes(modRecord) {
	const modTypes = []
	const modDesc = modRecord?.modDesc ?? {}
	const storeItems = Number.parseInt(modDesc.storeItems ?? 0, 10)
	const scriptFiles = Number.parseInt(modDesc.scriptFiles ?? 0, 10)

	if ( modDesc.mapConfigFile !== null && typeof modDesc.mapConfigFile !== 'undefined' ) { modTypes.push('Map') }
	if ( storeItems > 0 ) { modTypes.push('Store item') }
	if ( scriptFiles > 0 ) { modTypes.push(storeItems > 0 ? 'Scripted item' : 'Gameplay script') }
	if ( modRecord?.fileDetail?.isFolder ) { modTypes.push('Folder mod') }
	if ( modTypes.length === 0 ) { modTypes.push('Other') }

	return modTypes
}

// eslint-disable-next-line complexity
function collectionModVaultMetadata(modRecord, collectKey, context = {}) {
	const collectionName = context.collectionNames?.get(collectKey) ?? serveIPC.modCollect.mapCollectionToName(collectKey) ?? collectKey
	const sourceURL = context.sourceSites?.[modRecord.fileDetail.shortName] ?? serveIPC.storeSites.get(modRecord.fileDetail.shortName, null)
	const modHubRecord = modRecord.modHub ?? {}
	const modHubMetadata = getCachedModHubMetadata(modHubRecord.id, context.cachedModHubMetadata ?? null)
	const storeItemMetadata = storeItemVaultMetadataForMod(modRecord, context.includeDetail)

	return {
		author         : modRecord.modDesc?.author ?? null,
		collectionName,
		equipmentSpecs : storeItemMetadata.equipmentSpecs,
		fileName       : path.basename(modRecord.fileDetail.fullPath),
		gameVersion    : modRecord.gameVersion,
		itemBrands     : uniqueCleanArray([...safeModArray(modRecord.has_brands), ...storeItemMetadata.itemBrands]),
		itemCategories : uniqueCleanArray([...safeModArray(modRecord.has_cats), ...storeItemMetadata.itemCategories]),
		mapConfigFile  : modRecord.modDesc?.mapConfigFile ?? null,
		modHubCategory : modHubMetadata?.category ?? null,
		modHubCategoryPath : modHubMetadata?.categoryPath ?? [],
		modHubID       : modHubRecord.id ?? null,
		modHubReleased : modHubMetadata?.released ?? null,
		modHubScreenshots : mergeModHubScreenshots([modHubMetadata?.screenshots ?? []]),
		modHubVersion  : modHubRecord.version ?? null,
		modIcon        : modRecord.modDesc?.iconImage ?? null,
		modName        : modRecord.fileDetail.shortName,
		modTypes       : detectVaultModTypes(modRecord),
		scriptFiles    : Number.parseInt(modRecord.modDesc?.scriptFiles ?? 0, 10) || 0,
		source         : 'Collection',
		sourceURL,
		storeItemPreviews : storeItemMetadata.storeItemPreviews,
		storeItems     : Number.parseInt(modRecord.modDesc?.storeItems ?? 0, 10) || 0,
		storeItemTypes : storeItemMetadata.storeItemTypes,
		version        : modRecord.modDesc?.version ?? null,
	}
}

function getCachedModHubMetadata(modHubID, cachedModHubMetadata = null) {
	if ( modHubID === null || typeof modHubID === 'undefined' ) { return null }
	if ( cachedModHubMetadata !== null ) { return cachedModHubMetadata[modHubID] ?? null }
	return getModHubMetadataSnapshot()[modHubID] ?? null
}

function modHubPageUnavailable(metadata) {
	return metadata?.ok === false && Object.prototype.hasOwnProperty.call(metadata, 'checkedAt')
}

function modHubCacheFresh(record) {
	const checkedAt = new Date(record?.checkedAt ?? 0)
	if ( Number.isNaN(checkedAt.getTime()) ) { return false }
	return (Date.now() - checkedAt.getTime()) < (record?.ok === true ? 1000 * 60 * 60 * 24 * 14 : UPDATE_REMOTE_FAILURE_CACHE_MS)
}

function modHubTextLines(html) {
	return decodeHTMLEntities(html)
		.replace(/<script[\s\S]*?<\/script>/giu, ' ')
		.replace(/<style[\s\S]*?<\/style>/giu, ' ')
		.replace(/<[^>]+>/gu, '\n')
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line !== '')
}

function extractModHubDetail(compactText, label) {
	const labelIndex = compactText.findIndex((line) => line.toLowerCase() === label)
	if ( labelIndex === -1 ) { return null }
	const knownLabels = new Set(['game', 'manufacturer', 'category', 'author', 'filename', 'size', 'version', 'released', 'platform', 'user rating'])
	return compactText.slice(labelIndex + 1, labelIndex + 5).find((line) => !knownLabels.has(line.toLowerCase())) ?? null
}

function extractModHubCategory(html, compactText = modHubTextLines(html)) {
	const detailLabels = new Set([
		'game',
		'manufacturer',
		'category',
		'author',
		'filename',
		'size',
		'version',
		'released',
		'platform',
		'user rating',
	])
	const contextLabels = new Set(['author', 'filename', 'size', 'version', 'released', 'platform'])
	const categoryIndexes = compactText
		.map((line, index) => line.toLowerCase() === 'category' ? index : -1)
		.filter((index) => index !== -1)

	for ( const categoryIndex of categoryIndexes ) {
		const nextLines = compactText.slice(categoryIndex + 1, categoryIndex + 12)
		const hasDetailContext = nextLines.some((line) => contextLabels.has(line.toLowerCase()))
		if ( !hasDetailContext ) { continue }

		const category = nextLines.find((line) => !detailLabels.has(line.toLowerCase()))
		if ( typeof category === 'string' && category !== '' ) { return category }
	}

	return null
}

function extractModHubDownloadURL(html) {
	for ( const match of html.matchAll(/href\s*=\s*["']([^"']+\.zip(?:\?[^"']*)?)["']/giu) ) {
		try {
			const downloadURL = new URL(decodeHTMLEntities(match[1]), 'https://www.farming-simulator.com/')
			const isOfficialCDN = /^cdn\d+\.giants-software\.com$/iu.test(downloadURL.hostname)
			if ( downloadURL.protocol === 'https:' && isOfficialCDN && downloadURL.pathname.startsWith('/modHub/storage/') ) {
				return downloadURL.toString()
			}
		} catch { /* Ignore malformed links and continue looking for the official CDN ZIP. */ }
	}
	return null
}

function extractModHubAuthorURL(html) {
	const decodedHTML = decodeHTMLEntities(html)
	for ( const match of decodedHTML.matchAll(/href\s*=\s*["']([^"']+)["']/giu) ) {
		try {
			const authorPageURL = new URL(match[1], 'https://www.farming-simulator.com/')
			const orgID = authorPageURL.searchParams.get('org_id')
			if (
				authorPageURL.hostname.toLowerCase() === 'www.farming-simulator.com' &&
				authorPageURL.pathname.endsWith('/mods.php') &&
				authorPageURL.searchParams.get('filter') === 'org' &&
				/^\d+$/u.test(orgID ?? '')
			) {
				return `https://www.farming-simulator.com/mods.php?title=fs2025&filter=org&org_id=${encodeURIComponent(orgID)}&page=0`
			}
		} catch {
			// Ignore malformed links and continue looking for the ModHub author page.
		}
	}
	return null
}

function extractModHubScreenshots(html, limit = 24) {
	const screenshots = []
	const seenImages = new Set()
	const decodedHTML = decodeHTMLEntities(html)
	const addImage = (rawURL, rawLabel = '') => {
		if ( screenshots.length >= limit ) { return }
		const url = safeRemoteImageURL(rawURL)
		if ( url === null || seenImages.has(url) ) { return }
		const lowerURL = url.toLowerCase()
		if ( /(?:favicon|logo|icon|button|badge|flag|qrcode|avatar|brand)/iu.test(lowerURL) ) { return }
		if ( !/(?:screenshot|screen|image|modhub|storage|upload)/iu.test(lowerURL) ) { return }
		seenImages.add(url)
		screenshots.push({
			name : typeof rawLabel === 'string' && rawLabel.trim() !== '' ? rawLabel.trim() : `ModHub screenshot ${screenshots.length + 1}`,
			url,
		})
	}

	for ( const match of decodedHTML.matchAll(/<img\b[^>]*>/giu) ) {
		const tag = match[0]
		const label = tag.match(/\b(?:alt|title)\s*=\s*["']([^"']*)["']/iu)?.[1] ?? ''
		const sources = [...tag.matchAll(/\b(?:src|data-src|data-full|data-original|data-lazy-src)\s*=\s*["']([^"']+)["']/giu)]
		for ( const source of sources ) { addImage(source[1], label) }
	}

	for ( const match of decodedHTML.matchAll(/href\s*=\s*["']([^"']+\.(?:jpe?g|png|webp)(?:\?[^"']*)?)["']/giu) ) {
		addImage(match[1])
	}

	return screenshots
}

// eslint-disable-next-line complexity
async function fetchModHubMetadata(modHubID, { force = false } = {}) {
	if ( modHubID === null || typeof modHubID === 'undefined' ) { return null }

	const idString = modHubID.toString()
	const cached = getCachedModHubMetadata(idString)
	if (
		!force &&
		cached !== null &&
		modHubCacheFresh(cached) &&
		Object.prototype.hasOwnProperty.call(cached, 'authorURL') &&
		Object.prototype.hasOwnProperty.call(cached, 'released') &&
		Object.prototype.hasOwnProperty.call(cached, 'screenshots') &&
		Object.prototype.hasOwnProperty.call(cached, 'category')
	) { return cached }

	const url = funcLib.general.doModHub(idString)
	const metadata = {
		author       : null,
		authorURL    : null,
		category     : null,
		categoryPath : [],
		checkedAt    : new Date().toISOString(),
		downloadURL  : null,
		fileName     : null,
		id           : idString,
		ok           : false,
		released     : null,
		screenshots  : [],
		url,
		version      : null,
	}

	try {
		const html = await fetchWithTimeout(url, {}, async (response) => {
			if ( !response.ok ) { throw new Error(`ModHub returned ${response.status}`) }
			return response.text()
		})
		const parseStartedAt = performance.now()
		const compactText = modHubTextLines(html)
		if ( compactText.some((line) => /^Error: Mod not found$/iu.test(line)) ) { throw new Error('modhub_listing_not_found') }
		const category = extractModHubCategory(html, compactText)
		metadata.category = category
		metadata.categoryPath = category === null ? [] : category.split(/\s+-\s+/u).map((part) => part.trim()).filter((part) => part !== '')
		metadata.authorURL = extractModHubAuthorURL(html)
		metadata.author = extractModHubDetail(compactText, 'author')
		metadata.downloadURL = extractModHubDownloadURL(html)
		metadata.fileName = extractModHubDetail(compactText, 'filename')
		metadata.released = extractModHubDetail(compactText, 'released')
		metadata.screenshots = extractModHubScreenshots(html)
		metadata.version = extractModHubDetail(compactText, 'version')
		metadata.ok = category !== null || metadata.fileName !== null || metadata.version !== null
		const diagnostics = remoteCheckDiagnostics.getStore()
		if ( diagnostics ) { diagnostics.parseMS = performance.now() - parseStartedAt }
	} catch (err) {
		metadata.error = err.message
	}

	// Failed refreshes must not erase previously successful descriptive metadata.
	if ( metadata.ok || cached?.ok !== true ) {
		getModHubMetadataSnapshot()[idString] = metadata
		pendingModHubMetadata.set(idString, metadata)
		scheduleUpdateRemoteCacheFlush()
		invalidateModLibrarySummary()
	}
	return metadata
}

// eslint-disable-next-line complexity
async function getModHubLatestUpdate(modHubID, force = false) {
	if ( modHubID === null || typeof modHubID === 'undefined' ) {
		return { ok : false, error : 'missing_modhub_id' }
	}

	const cached = getCachedModHubMetadata(modHubID)
	const metadata = await fetchModHubMetadata(modHubID, {
		force : force ||
			Date.now() - new Date(cached?.checkedAt ?? 0).getTime() >= UPDATE_REMOTE_CACHE_MS ||
			cached?.downloadURL === null ||
			typeof cached?.downloadURL === 'undefined' ||
			!Object.prototype.hasOwnProperty.call(cached ?? {}, 'authorURL') ||
			!Object.prototype.hasOwnProperty.call(cached ?? {}, 'released') ||
			!Object.prototype.hasOwnProperty.call(cached ?? {}, 'screenshots') ||
			!Object.prototype.hasOwnProperty.call(cached ?? {}, 'category'),
	})
	if ( metadata?.ok !== true || typeof metadata.version !== 'string' ) {
		return { ok : false, error : metadata?.error ?? 'modhub_metadata_unavailable' }
	}

	const assetName = metadata.fileName ?? (typeof metadata.downloadURL === 'string' ? path.basename(new URL(metadata.downloadURL).pathname) : null)
	return {
		authorURL : metadata.authorURL,
		assetName,
		category : metadata.category,
		categoryPath : metadata.categoryPath ?? [],
		downloadURL : metadata.downloadURL,
		hasDownload : typeof metadata.downloadURL === 'string' && typeof assetName === 'string' && assetName.toLowerCase().endsWith('.zip'),
		modHubID    : metadata.id,
		ok          : true,
		released    : metadata.released,
		screenshots : mergeModHubScreenshots([metadata.screenshots ?? []]),
		source      : 'modhub',
		url         : metadata.url,
		version     : metadata.version,
	}
}

async function sha256File(filePath) {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash('sha256')
		const stream = fs.createReadStream(filePath)
		stream.on('error', reject)
		stream.on('data', (chunk) => { hash.update(chunk) })
		stream.on('end', () => { resolve(hash.digest('hex')) })
	})
}

function sourceHashCacheKey(filePath) {
	if ( typeof filePath !== 'string' ) { return '' }
	const resolvedPath = path.resolve(filePath)
	return process.platform === 'win32' ? resolvedPath.toLocaleLowerCase() : resolvedPath
}

async function sourceFileHash(filePath, fileStat, timingStats = null, sourceHashCache = null) {
	const cacheKey = sourceHashCacheKey(filePath)
	const cachedEntry = cacheKey === '' || typeof sourceHashCache !== 'object' || sourceHashCache === null
		? null
		: sourceHashCache[cacheKey]

	if (
		typeof cachedEntry?.hash === 'string' &&
		cachedEntry.size === fileStat.size &&
		cachedEntry.mtimeMs === fileStat.mtimeMs
	) {
		incrementPerformanceStat(timingStats, 'registerHashCacheHits')
		return cachedEntry.hash
	}

	const hashStartedAt = performance.now()
	const hash = await sha256File(filePath)
	addPerformanceStat(timingStats, 'registerHashMS', performance.now() - hashStartedAt)
	incrementPerformanceStat(timingStats, 'registerHashCacheMisses')

	if ( cacheKey !== '' && typeof sourceHashCache === 'object' && sourceHashCache !== null ) {
		sourceHashCache[cacheKey] = {
			hash,
			lastSeenAt : new Date().toISOString(),
			mtimeMs : fileStat.mtimeMs,
			size    : fileStat.size,
		}
		incrementPerformanceStat(timingStats, 'registerHashCacheUpdates')
	}

	return hash
}

function cachedSourceHash(filePath, fileStat, sourceHashCache = null) {
	const cacheKey = sourceHashCacheKey(filePath)
	if ( cacheKey === '' || typeof sourceHashCache !== 'object' || sourceHashCache === null ) { return null }
	const cachedEntry = sourceHashCache[cacheKey]
	if (
		typeof cachedEntry?.hash === 'string' &&
		cachedEntry.size === fileStat.size &&
		cachedEntry.mtimeMs === fileStat.mtimeMs
	) {
		return cachedEntry.hash
	}
	return null
}

function modLibraryFilePath(hash, fileName) {
	const ext = path.extname(safeDownloadFileName(fileName)) || '.zip'
	return path.join(modLibraryFilesFolder(), hash.slice(0, 2), `${hash}${ext}`)
}

function defaultModLibraryFolder() {
	return path.join(app.getPath('userData'), 'mod-library')
}

function installedModLibraryFolder() {
	const installFolder = app.isPackaged ? path.dirname(app.getPath('exe')) : process.cwd()
	return path.join(installFolder, 'mod-library')
}

function existingModLibraryFolderHasData(folderPath) {
	try {
		const filesFolder = path.join(folderPath, 'files')
		return fs.existsSync(filesFolder) && fs.readdirSync(filesFolder).length !== 0
	} catch {
		return false
	}
}

function modLibraryFolder() {
	if ( directImportVaultRoot !== null ) { return directImportVaultRoot }
	const storedFolder = serveIPC.storeLibrary.get('vaultFolder', '')
	if ( typeof storedFolder === 'string' && storedFolder.trim() !== '' && path.isAbsolute(storedFolder) ) {
		return path.resolve(storedFolder)
	}

	const installedFolder = installedModLibraryFolder()
	const userDefaultFolder = defaultModLibraryFolder()
	if ( !sameFileSystemPath(installedFolder, userDefaultFolder) && existingModLibraryFolderHasData(installedFolder) && !existingModLibraryFolderHasData(userDefaultFolder) ) {
		return installedFolder
	}

	return userDefaultFolder
}

function modLibraryFilesFolder() {
	return path.join(modLibraryFolder(), 'files')
}

function isPathInsideFolder(childPath, parentPath) {
	const resolvedChild = path.resolve(childPath)
	const resolvedParent = path.resolve(parentPath)
	const relativePath = path.relative(resolvedParent, resolvedChild)
	return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}

function sameFileSystemPath(firstPath, secondPath) {
	const resolvedFirst = path.resolve(firstPath)
	const resolvedSecond = path.resolve(secondPath)
	return process.platform === 'win32' ?
		resolvedFirst.toLocaleLowerCase() === resolvedSecond.toLocaleLowerCase() :
		resolvedFirst === resolvedSecond
}

function rewritePathBetweenFolders(value, oldRoot, newRoot) {
	if ( typeof value !== 'string' || value.trim() === '' || !isPathInsideFolder(value, oldRoot) ) { return value }
	return path.join(newRoot, path.relative(oldRoot, value))
}

function rewriteVaultHistoryPaths(oldFilesRoot, newFilesRoot) {
	const historyEntries = serveIPC.storeHistory.get('entries', [])
	if ( !Array.isArray(historyEntries) ) { return 0 }

	let updated = 0
	const nextEntries = historyEntries.map((entry) => {
		if ( typeof entry !== 'object' || entry === null || Array.isArray(entry) ) { return entry }
		const nextEntry = { ...entry }
		for ( const field of ['backupPath', 'currentLibraryPath', 'stagedPath'] ) {
			const nextPath = rewritePathBetweenFolders(nextEntry[field], oldFilesRoot, newFilesRoot)
			if ( nextPath !== nextEntry[field] ) {
				nextEntry[field] = nextPath
				updated++
			}
		}
		return nextEntry
	})

	if ( updated !== 0 ) { serveIPC.storeHistory.set('entries', nextEntries) }
	return updated
}

async function targetVaultFolderIsUsable(targetFolder) {
	const existingTargetItems = await fsPromise.readdir(targetFolder, { withFileTypes : true })
	if ( existingTargetItems.length === 0 ) { return true }
	return existingTargetItems.every((entry) => ['files', 'index'].includes(entry.name) && entry.isDirectory())
}

async function collectModLibraryFileMoves(sourceFolder, relativeFolder = '') {
	if ( !fs.existsSync(sourceFolder) ) { return [] }
	const entries = await fsPromise.readdir(path.join(sourceFolder, relativeFolder), { withFileTypes : true })
	const files = []
	for ( const entry of entries ) {
		const relativePath = path.join(relativeFolder, entry.name)
		if ( entry.isDirectory() ) {
			// eslint-disable-next-line no-await-in-loop
			files.push(...await collectModLibraryFileMoves(sourceFolder, relativePath))
			continue
		}
		if ( !entry.isFile() ) { continue }
		// eslint-disable-next-line no-await-in-loop
		const fileStat = await fsPromise.stat(path.join(sourceFolder, relativePath))
		files.push({ relativePath, size : fileStat.size })
	}
	return files
}

function formatMoveDuration(milliseconds) {
	if ( !Number.isFinite(milliseconds) || milliseconds < 0 ) { return 'unknown' }
	const seconds = Math.ceil(milliseconds / 1000)
	if ( seconds < 60 ) { return `${seconds}s` }
	const minutes = Math.floor(seconds / 60)
	const remainingSeconds = seconds % 60
	if ( minutes < 60 ) { return `${minutes}m ${remainingSeconds}s` }
	const hours = Math.floor(minutes / 60)
	const remainingMinutes = minutes % 60
	return `${hours}h ${remainingMinutes}m`
}

function vaultMoveProgressLabel(stats, totalFiles, etaMS = null) {
	const etaText = etaMS === null ? '' : `, ETA ${formatMoveDuration(etaMS)}`
	return `Moving Vault: ${stats.processedFiles} / ${totalFiles} files${etaText}`
}

async function copyModLibraryFiles(sourceFolder, targetFolder, onProgress = null) {
	const stats = {
		copiedFiles  : 0,
		processedBytes : 0,
		processedFiles : 0,
		recopiedFiles : 0,
		skippedFiles : 0,
		totalBytes   : 0,
		totalFiles   : 0,
	}

	if ( !fs.existsSync(sourceFolder) ) {
		await fsPromise.mkdir(targetFolder, { recursive : true })
		return stats
	}

	await fsPromise.mkdir(targetFolder, { recursive : true })
	const files = await collectModLibraryFileMoves(sourceFolder)
	stats.totalFiles = files.length
	stats.totalBytes = files.reduce((sum, file) => sum + file.size, 0)
	const startedAt = performance.now()
	let lastProgressAt = 0
	const emitProgress = (force = false) => {
		if ( typeof onProgress !== 'function' ) { return }
		const now = performance.now()
		if ( !force && now - lastProgressAt < 250 ) { return }
		lastProgressAt = now
		const elapsedMS = Math.max(1, now - startedAt)
		const remainingBytes = Math.max(0, stats.totalBytes - stats.processedBytes)
		const bytesPerMS = stats.processedBytes / elapsedMS
		const etaMS = bytesPerMS > 0 && remainingBytes > 0 ? remainingBytes / bytesPerMS : null
		onProgress({
			label : vaultMoveProgressLabel(stats, stats.totalFiles, etaMS),
			value : stats.totalBytes === 0 ? 100 : (stats.processedBytes / stats.totalBytes) * 100,
		})
	}

	emitProgress(true)
	for ( const file of files ) {
		const sourcePath = path.join(sourceFolder, file.relativePath)
		const targetPath = path.join(targetFolder, file.relativePath)
		// eslint-disable-next-line no-await-in-loop
		await fsPromise.mkdir(path.dirname(targetPath), { recursive : true })

		let targetStat = null
		try {
			// eslint-disable-next-line no-await-in-loop
			targetStat = await fsPromise.stat(targetPath)
		} catch {
			targetStat = null
		}

		if ( targetStat !== null && targetStat.isFile() && targetStat.size === file.size ) {
			stats.skippedFiles++
		} else {
			// eslint-disable-next-line no-await-in-loop
			await fsPromise.copyFile(sourcePath, targetPath)
			if ( targetStat === null ) {
				stats.copiedFiles++
			} else {
				stats.recopiedFiles++
			}
		}
		stats.processedBytes += file.size
		stats.processedFiles++
		emitProgress()
	}

	emitProgress(true)
	return stats
}

async function chooseModLibraryFolder(parentWindow = null) {
	const dialogOptions = {
		buttonLabel : 'Use this folder',
		message     : 'Choose a folder for the Mod Vault.',
		properties  : ['openDirectory', 'createDirectory'],
		title       : 'Choose Mod Vault folder',
	}
	const hasParentWindow = parentWindow !== null && typeof parentWindow.isDestroyed === 'function' && !parentWindow.isDestroyed()
	const result = hasParentWindow ? await dialog.showOpenDialog(parentWindow, dialogOptions) : await dialog.showOpenDialog(dialogOptions)
	if ( result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0 ) {
		return null
	}
	return path.resolve(result.filePaths[0])
}

async function moveModLibraryFolder(onProgress = null, targetFolderOverride = null, parentWindow = null) {
	return withVaultMutation(() => moveModLibraryFolderImpl(onProgress, targetFolderOverride, parentWindow))
}

function emitVaultMoveProgress(onProgress, label, value = null) {
	if ( typeof onProgress === 'function' ) { onProgress({ label, value }) }
}

async function moveModLibraryFolderImpl(onProgress = null, targetFolderOverride = null, parentWindow = null) {
	const currentFolder = modLibraryFolder()
	const currentFilesFolder = modLibraryFilesFolder()
	const targetFolder = typeof targetFolderOverride === 'string' && targetFolderOverride.trim() !== '' ?
		path.resolve(targetFolderOverride) :
		await chooseModLibraryFolder(parentWindow)
	if ( targetFolder === null ) {
		return { cancelled : true, ok : false }
	}

	if ( sameFileSystemPath(targetFolder, currentFolder) ) {
		return { ok : false, error : 'That folder is already the active Vault folder.' }
	}
	if ( isPathInsideFolder(targetFolder, currentFolder) ) {
		return { ok : false, error : 'Choose a folder outside the current Vault folder.' }
	}
	if ( isPathInsideFolder(currentFolder, targetFolder) ) {
		return { ok : false, error : 'Choose an empty folder, not a parent folder that already contains the current Vault.' }
	}

	emitVaultMoveProgress(onProgress, 'Preparing Vault move...')

	await fsPromise.mkdir(targetFolder, { recursive : true })
	if ( !await targetVaultFolderIsUsable(targetFolder) ) {
		return { ok : false, error : 'Choose an empty folder or a previous partial Vault move folder.' }
	}

	const targetFilesFolder = path.join(targetFolder, 'files')
	emitVaultMoveProgress(onProgress, 'Checking Vault files to move...')
	const copyStats = await copyModLibraryFiles(currentFilesFolder, targetFilesFolder, onProgress)

	const records = getRawStoredModLibraryRecords()
	let updatedRecords = 0
	for ( const record of Object.values(records) ) {
		if ( typeof record !== 'object' || record === null || Array.isArray(record) ) { continue }
		const nextPath = rewritePathBetweenFolders(record.filePath, currentFilesFolder, targetFilesFolder)
		if ( nextPath !== record.filePath ) {
			record.filePath = nextPath
			updatedRecords++
		}
	}

	const updatedHistoryPaths = rewriteVaultHistoryPaths(currentFilesFolder, targetFilesFolder)
	serveIPC.storeLibrary.set('vaultFolder', targetFolder)
	serveIPC.storeLibrary.set('records', records)
	invalidateModLibrarySummary()
	if ( typeof onProgress === 'function' ) {
		onProgress({ label : 'Deleting old Vault folder...', value : 99 })
	}
	let oldFolderDeleted = false
	let oldFolderDeleteError = null
	try {
		await fsPromise.rm(currentFolder, { force : true, recursive : true })
		oldFolderDeleted = true
	} catch (err) {
		oldFolderDeleteError = err.message
	}
	if ( typeof onProgress === 'function' ) {
		onProgress({ label : 'Vault move complete.', value : 100 })
	}
	serveIPC.log.info('mod-vault', `Vault folder moved from ${currentFolder} to ${targetFolder}; records=${updatedRecords} historyPaths=${updatedHistoryPaths} copied=${copyStats.copiedFiles} skipped=${copyStats.skippedFiles} recopied=${copyStats.recopiedFiles} oldDeleted=${oldFolderDeleted.toString()}`)

	return {
		copyStats,
		folder : targetFolder,
		ok     : true,
		oldFolderDeleted,
		oldFolderDeleteError,
		oldFolder : currentFolder,
		updatedHistoryPaths,
		updatedRecords,
	}
}

function getRawStoredModLibraryRecords() {
	const storedRecords = serveIPC.storeLibrary.get('records', {})
	if ( typeof storedRecords !== 'object' || storedRecords === null || Array.isArray(storedRecords) ) { return {} }
	return storedRecords
}

function getStoredModLibraryRecords() {
	const storedRecords = getRawStoredModLibraryRecords()

	return Object.fromEntries(Object.entries(storedRecords)
		.filter(([, record]) => typeof record === 'object' && record !== null && !Array.isArray(record))
		.map(([hash, record]) => [hash, {
			...record,
			modNames : normalizedVaultModNames(
				Array.isArray(record.modNames) && record.modNames.length !== 0 ? record.modNames : record.fileName
			),
		}]))
}

const MOD_LIBRARY_INDEX_SCHEMA = 2
const modLibrarySummaryCache = new Map()
const vaultDetailCache = new Map()
let modLibraryIndexWarmupStarted = false
let modLibraryIndexEntrySnapshot = null
let modLibraryIndexIdleQueue = []
let modLibraryIndexIdleTimer = null
let modLibraryIndexCleanupTimer = null
let modLibraryIndexRevision = 0
let modFolderScanStartedAt = null
let modListPublicationAfterScan = Promise.resolve()

function scheduleModLibraryIndexCleanup(delay = 30000) {
	clearTimeout(modLibraryIndexCleanupTimer)
	modLibraryIndexCleanupTimer = setTimeout(() => {
		modLibraryIndexCleanupTimer = null
		const startedAt = performance.now()
		fsPromise.rm(modLibraryIndexFolder(), { force : true, recursive : true })
			.then(() => {
				serveIPC.log.info('performance', `Deferred Vault index cleanup took ${(performance.now() - startedAt).toFixed(1)} ms`)
			})
			.catch((err) => {
				serveIPC.log.warning('performance', 'Deferred Vault index cleanup failed', err)
			})
	}, delay)
}

function invalidateModLibrarySummary({ deferDiskCleanup = false } = {}) {
	modLibrarySummaryCache.clear()
	vaultDetailCache.clear()
	modLibraryIndexWarmupStarted = false
	modLibraryIndexRevision++
	modLibraryIndexEntrySnapshot = null
	modLibraryIndexIdleQueue = []
	clearTimeout(modLibraryIndexIdleTimer)
	modLibraryIndexIdleTimer = null
	if ( deferDiskCleanup ) {
		scheduleModLibraryIndexCleanup()
	} else {
		clearTimeout(modLibraryIndexCleanupTimer)
		modLibraryIndexCleanupTimer = null
		fs.rmSync(modLibraryIndexFolder(), { force : true, recursive : true })
	}
}

async function wipeModLibraryForTesting() {
	return withVaultMutation(() => wipeModLibraryForTestingImpl())
}

async function wipeModLibraryForTestingImpl() {
	const vaultFolder = modLibraryFolder()
	const filesFolder = modLibraryFilesFolder()
	const records = getRawStoredModLibraryRecords()
	const recordCount = Object.keys(records).length

	updateRemoteCache.clear()
	updateRemoteInFlight.clear()
	updateRemoteDiskCache = {}
	updateRemoteCacheDirty = false
	modHubMetadataSnapshot = {}
	pendingModHubMetadata.clear()
	clearTimeout(updateRemoteCacheFlushTimer)
	updateRemoteCacheFlushTimer = null

	serveIPC.storeLibrary.set('records', {})
	serveIPC.storeLibrary.set('notes', {})
	serveIPC.storeLibrary.set('tags', {})
	serveIPC.storeLibrary.set('modHub', {})
	serveIPC.storeLibrary.set('sourceHashCache', {})
	serveIPC.storeLibrary.set(UPDATE_REMOTE_CACHE_STORE_KEY, {})
	getUpdateRemoteStore().set(UPDATE_REMOTE_CACHE_STORE_KEY, {})

	invalidateModLibrarySummary()
	await fsPromise.rm(filesFolder, { force : true, recursive : true })
	await fsPromise.mkdir(filesFolder, { recursive : true })

	serveIPC.log.warning('mod-vault', `Vault wiped for testing; folder=${vaultFolder} records=${recordCount}`)
	return {
		filesFolder,
		folder : vaultFolder,
		ok     : true,
		records : recordCount,
	}
}

function modLibraryIndexFolder() {
	return path.join(modLibraryFolder(), 'index')
}

function modLibraryIndexFilePath(gameKey) {
	return path.join(modLibraryIndexFolder(), `vault-index-${gameKey}.json`)
}

function modLibraryIndexGameKeys() {
	return ['all', 'unknown', ...supportedModLibraryGameVersions().map((version) => `fs${version}`)]
}

function supportedModLibraryGameVersions() {
	return funcLib.gameSet.verList().map(([version]) => Number.parseInt(version, 10))
}

function normalizeModLibraryGameVersion(value) {
	let version = null
	if ( Number.isFinite(value) ) {
		version = Math.trunc(value)
	} else if ( typeof value === 'string' ) {
		const match = value.trim().match(/^(?:FS|Farming Simulator)?\s*(\d{2,4})$/iu)
		if ( match !== null ) {
			const parsedValue = Number.parseInt(match[1], 10)
			version = parsedValue >= 2000 ? parsedValue - 2000 : parsedValue
		}
	}
	return supportedModLibraryGameVersions().includes(version) ? version : null
}

function modLibraryGameKey(value, fallback = 'all') {
	if ( value === '' || value === 'all' ) { return 'all' }
	if ( value === 'unknown' ) { return 'unknown' }
	const version = normalizeModLibraryGameVersion(value)
	return version === null ? fallback : `fs${version}`
}

function inferredModLibraryGameVersions(record = {}) {
	const sourceText = [
		record.fileName,
		...(Array.isArray(record.modNames) ? record.modNames : []),
	].filter((value) => typeof value === 'string').join(' ')
	const matches = [...sourceText.matchAll(/\bFS(\d{2})_/giu)]
	return uniqueCleanNumberArray(matches
		.map((match) => normalizeModLibraryGameVersion(match[1]))
		.filter((version) => version !== null))
}

function modLibraryRecordGameVersions(record = {}) {
	const storedVersions = uniqueCleanNumberArray((record.gameVersions ?? [])
		.map((version) => normalizeModLibraryGameVersion(version))
		.filter((version) => version !== null))
	return storedVersions.length === 0 ? inferredModLibraryGameVersions(record) : storedVersions
}

function modLibraryRequestedGameKey(gameVersion) {
	if ( gameVersion === null || typeof gameVersion === 'undefined' ) {
		return modLibraryGameKey(serveIPC.storeSet.get('game_version'), 'all')
	}
	return modLibraryGameKey(gameVersion, 'all')
}

function modLibraryEntryGameKeys(entry) {
	const versions = modLibraryRecordGameVersions(entry)
	return versions.length === 0 ? ['unknown'] : versions.map((version) => `fs${version}`)
}

function modLibraryEntryMatchesGameKey(entry, gameKey) {
	if ( gameKey === 'all' ) { return true }
	return modLibraryEntryGameKeys(entry).includes(gameKey)
}

function populatedModLibraryIndexGameKeys(entries) {
	const keys = new Set(['all'])
	for ( const entry of entries ) {
		for ( const gameKey of modLibraryEntryGameKeys(entry) ) {
			keys.add(gameKey)
		}
	}
	return modLibraryIndexGameKeys().filter((gameKey) => keys.has(gameKey))
}

function getVaultDetailRecord(hash) {
	if ( vaultDetailCache.has(hash) ) { return vaultDetailCache.get(hash) }

	const record = getStoredModLibraryRecords()[hash]
	if ( typeof record?.filePath !== 'string' || !fs.existsSync(record.filePath) ) {
		throw new Error('The stored Vault ZIP could not be found.')
	}

	const parsedRecord = parseVaultDetailMod(record, hash)
	const detailRecord = parsedRecord.includeDetail
	const canonicalModName = vaultDetailModName(record, parsedRecord)
	const currentCollection = vaultDetailCollectionKey(record, canonicalModName)
	parsedRecord.fileDetail.shortName = canonicalModName
	parsedRecord.fileDetail.fullPath = record.filePath
	const currentModHub = serveIPC.modCollect.modHubFullRecord(parsedRecord)
	const storedModHubID = record.modHubIDs?.[0]
	parsedRecord.colUUID = `vault--${hash}`
	parsedRecord.currentCollection = currentCollection
	parsedRecord.gameVersion = record.gameVersions?.[0] ?? funcLib.prefs.ver()
	parsedRecord.has_brands = detailRecord?.itemBrands ?? []
	parsedRecord.has_cats = detailRecord?.itemCategories ?? []
	parsedRecord.detailContext = {
		displayCollectionKey  : currentCollection,
		displayCollectionName : vaultDetailCollectionName(currentCollection, record),
		isVaultRecord         : true,
		sourceLookupName      : canonicalModName,
		sourceURL             : vaultDetailSourceURL(record, canonicalModName),
		modHubScreenshots     : mergeModHubScreenshots([record.modHubScreenshots ?? []]),
		vaultFileName         : record.fileName ?? path.basename(record.filePath),
		vaultHash             : hash,
		vaultPath             : record.filePath,
	}
	parsedRecord.includeDetail = 2
	parsedRecord.isVaultRecord = true
	parsedRecord.modHub = vaultDetailModHub(record, currentModHub, storedModHubID)

	const result = [parsedRecord, detailRecord]
	vaultDetailCache.set(hash, result)
	return result
}

function parseVaultDetailMod(record, hash) {
	const fileName = safeDownloadFileName(record.fileName ?? path.basename(record.filePath))
	const tempDir = path.join(app.getPath('temp'), `fsgma-vault-detail-${process.pid}-${hash}`)
	const tempPath = path.join(tempDir, fileName)

	try {
		fs.rmSync(tempDir, { force : true, recursive : true })
		fs.mkdirSync(tempDir, { recursive : true })
		fs.linkSync(record.filePath, tempPath)
		return JSON.parse(parseModLastPass(tempPath))
	} catch (err) {
		serveIPC.log.warning('mod-vault', `Could not parse ${fileName} with its Vault filename; falling back to stored path`, err.message)
		return JSON.parse(parseModLastPass(record.filePath))
	} finally {
		fs.rmSync(tempDir, { force : true, recursive : true })
	}
}

function vaultDetailModName(record, parsedRecord) {
	return normalizedVaultModNames([
		...(record.modNames ?? []),
		record.fileName,
		parsedRecord?.fileDetail?.shortName,
	]).at(0) ?? parsedRecord.fileDetail.shortName
}

function vaultDetailCollectionKey(record, modName) {
	const recordCollectionNames = new Set(Array.isArray(record.collections) ? record.collections : [])
	const collectionCandidates = [...serveIPC.modCollect.collections]
		.map((collectionKey) => ({
			key  : collectionKey,
			name : serveIPC.modCollect.mapCollectionToName(collectionKey) ?? collectionKey,
		}))
		.filter((collection) => recordCollectionNames.has(collection.name))

	return collectionCandidates.find((collection) => getCollectionModRecord(collection.key, modName) !== null)?.key ??
		collectionCandidates[0]?.key ??
		'vault'
}

function vaultDetailCollectionName(collectionKey, record) {
	if ( collectionKey !== 'vault' ) {
		return serveIPC.modCollect.mapCollectionToName(collectionKey) ?? collectionKey
	}
	return Array.isArray(record.collections) && record.collections.length !== 0 ? record.collections[0] : 'Mod Vault'
}

function vaultDetailSourceURL(record, modName) {
	const currentSource = serveIPC.storeSites.get(modName, '').trim()
	if ( currentSource !== '' ) { return currentSource }
	const storedSource = typeof record.sourceURL === 'string' ? record.sourceURL.trim() : ''
	if ( storedSource !== '' ) { return storedSource }
	return ''
}

function vaultDetailModHub(record, currentModHub, storedModHubID) {
	const modHubID = currentModHub.id ?? (typeof storedModHubID === 'undefined' ? null : Number.parseInt(storedModHubID, 10))
	const cachedModHubMetadata = getCachedModHubMetadata(modHubID)
	return {
		...currentModHub,
		id      : modHubID,
		version : modHubPageUnavailable(cachedModHubMetadata) ?
			null :
			(cachedModHubMetadata?.version ?? currentModHub.version ?? record.modHubLatestVersion ?? record.modHubVersions?.[0] ?? null),
	}
}

function mergeEquipmentSpecs(existingSpecs = {}, incomingSpecs = {}) {
	const mergedSpecs = {}
	for ( const field of ['priceMin', 'priceMax', 'horsepowerMin', 'horsepowerMax', 'speedLimitMax', 'fillLevelMax', 'weightMax'] ) {
		const existingValue = finiteNumber(existingSpecs[field])
		const incomingValue = finiteNumber(incomingSpecs[field])
		if ( existingValue === null && incomingValue === null ) { continue }
		if ( field.endsWith('Min') ) {
			mergedSpecs[field] = existingValue === null ? incomingValue : (incomingValue === null ? existingValue : Math.min(existingValue, incomingValue))
		} else {
			mergedSpecs[field] = existingValue === null ? incomingValue : (incomingValue === null ? existingValue : Math.max(existingValue, incomingValue))
		}
	}
	return mergedSpecs
}

function safeEquipmentSpecs(value) {
	if ( typeof value !== 'object' || value === null || Array.isArray(value) ) { return {} }
	return mergeEquipmentSpecs({}, value)
}

function normalizedRecordForVaultComparison(record) {
	const cleanRecord = { ...record }
	delete cleanRecord.updatedAt
	if ( Array.isArray(cleanRecord.collections) ) {
		cleanRecord.collections = uniqueCleanArray(cleanRecord.collections).toSorted((first, second) => first.localeCompare(second))
	}
	return cleanRecord
}

function recordsMatchWithoutUpdatedAt(firstRecord, secondRecord) {
	if ( typeof firstRecord !== 'object' || firstRecord === null || typeof secondRecord !== 'object' || secondRecord === null ) {
		return false
	}
	const firstClean = normalizedRecordForVaultComparison(firstRecord)
	const secondClean = normalizedRecordForVaultComparison(secondRecord)
	return JSON.stringify(firstClean) === JSON.stringify(secondClean)
}

function changedRecordFieldsWithoutUpdatedAt(firstRecord, secondRecord) {
	if ( typeof firstRecord !== 'object' || firstRecord === null || typeof secondRecord !== 'object' || secondRecord === null ) {
		return ['record']
	}
	const fields = new Set([...Object.keys(firstRecord), ...Object.keys(secondRecord)])
	fields.delete('updatedAt')
	return [...fields].filter((field) => {
		if ( field === 'collections' ) {
			return JSON.stringify(normalizedRecordForVaultComparison(firstRecord).collections ?? []) !==
				JSON.stringify(normalizedRecordForVaultComparison(secondRecord).collections ?? [])
		}
		return JSON.stringify(firstRecord[field]) !== JSON.stringify(secondRecord[field])
	})
}

function trackChangedRecordFields(stats, hash, nextRecord, originalRecord) {
	if ( typeof stats !== 'object' || stats === null ) { return }
	stats.changedRecordFields ??= {}
	for ( const field of changedRecordFieldsWithoutUpdatedAt(nextRecord, originalRecord) ) {
		stats.changedRecordFields[field] = (stats.changedRecordFields[field] ?? 0) + 1
	}
	stats.changedRecordSamples ??= []
	if ( stats.changedRecordSamples.length < 5 ) {
		stats.changedRecordSamples.push(hash)
	}
}

function trackTouchedVaultRecord(stats, hash) {
	if ( typeof stats !== 'object' || stats === null ) { return }
	stats.touchedRecordHashes ??= new Set()
	stats.touchedRecordHashes.add(hash)
}

function finalizeVaultRecordChangeStats(stats, records, originalRecords) {
	if ( typeof stats !== 'object' || stats === null ) { return }
	const touchedHashes = stats.touchedRecordHashes instanceof Set ? stats.touchedRecordHashes : new Set(Object.keys(records))
	stats.changedRecordFields = {}
	stats.changedRecordSamples = []
	stats.registerRecordChanges = 0
	stats.registerRecordSkips = 0

	for ( const hash of touchedHashes ) {
		if ( recordsMatchWithoutUpdatedAt(records[hash], originalRecords[hash]) ) {
			stats.registerRecordSkips++
		} else {
			stats.registerRecordChanges++
			trackChangedRecordFields(stats, hash, records[hash], originalRecords[hash])
		}
	}
}

async function tryIncrementalVaultCollectionImport(filePath, collectionName, records, sourceHashCache, timingStats = null) {
	const startedAt = performance.now()
	const fileStat = await fsPromise.stat(filePath)
	addPerformanceStat(timingStats, 'incrementalStatMS', performance.now() - startedAt)

	const hash = cachedSourceHash(filePath, fileStat, sourceHashCache)
	if ( hash === null ) {
		incrementPerformanceStat(timingStats, 'incrementalMisses')
		return false
	}

	const record = records[hash]
	if ( typeof record !== 'object' || record === null ) {
		incrementPerformanceStat(timingStats, 'incrementalFallbackMissingRecord')
		return false
	}
	if ( typeof record.filePath !== 'string' || !fs.existsSync(record.filePath) ) {
		incrementPerformanceStat(timingStats, 'incrementalFallbackMissingVaultFile')
		return false
	}

	trackTouchedVaultRecord(timingStats, hash)
	records[hash] = {
		...record,
		collections : uniqueCleanArray([...(record.collections ?? []), collectionName]),
	}
	incrementPerformanceStat(timingStats, 'incrementalHits')
	addPerformanceStat(timingStats, 'incrementalTotalMS', performance.now() - startedAt)
	return true
}

async function registerModLibraryFile(filePath, metadata = {}, suppliedTimingStats = null, options = {}) {
	return withVaultMutation(() => registerModLibraryFileImpl(filePath, metadata, suppliedTimingStats, options))
}

// eslint-disable-next-line complexity
async function registerModLibraryFileImpl(filePath, metadata = {}, suppliedTimingStats = null, options = {}) {
	const timingStats = suppliedTimingStats ?? modUpdateDiagnostics.getStore() ?? null
	const registerStartedAt = performance.now()
	const deferStore = options.deferStore === true
	const deferInvalidate = options.deferInvalidate === true
	if ( typeof filePath !== 'string' || !fs.existsSync(filePath) ) {
		throw new Error('Library source file was not found')
	}

	let stepStartedAt = performance.now()
	const fileStat = await fsPromise.stat(filePath)
	addPerformanceStat(timingStats, 'registerStatMS', performance.now() - stepStartedAt)

	stepStartedAt = performance.now()
	const hash = await sourceFileHash(filePath, fileStat, timingStats, options.sourceHashCache)
	trackTouchedVaultRecord(timingStats, hash)
	addPerformanceStat(timingStats, 'registerHashLookupMS', performance.now() - stepStartedAt)

	stepStartedAt = performance.now()
	const normalizedModName = normalizeVaultModName(metadata.modName)
	const suppliedFileName = safeDownloadFileName(metadata.fileName ?? path.basename(filePath))
	const normalizedFileName = normalizeVaultModName(suppliedFileName)
	const fileName = normalizedModName === ''
		? (normalizedFileName === '' ? suppliedFileName : safeDownloadFileName(`${normalizedFileName}.zip`))
		: safeDownloadFileName(`${normalizedModName}.zip`)
	const libraryPath = modLibraryFilePath(hash, fileName)
	addPerformanceStat(timingStats, 'registerNameMS', performance.now() - stepStartedAt)

	stepStartedAt = performance.now()
	await fsPromise.mkdir(path.dirname(libraryPath), { recursive : true })
	addPerformanceStat(timingStats, 'registerMkdirMS', performance.now() - stepStartedAt)

	if ( !fs.existsSync(libraryPath) ) {
		stepStartedAt = performance.now()
		await fsPromise.copyFile(filePath, libraryPath)
		addPerformanceStat(timingStats, 'registerCopyMS', performance.now() - stepStartedAt)
		incrementPerformanceStat(timingStats, 'registerCopies')
	} else {
		incrementPerformanceStat(timingStats, 'registerCopySkips')
	}

	stepStartedAt = performance.now()
	const records = typeof options.records === 'object' && options.records !== null ? options.records : getStoredModLibraryRecords()
	addPerformanceStat(timingStats, 'registerReadRecordsMS', performance.now() - stepStartedAt)

	const originalRecord = typeof options.originalRecords === 'object' && options.originalRecords !== null
		? options.originalRecords[hash]
		: undefined
	const existingRecord = records[hash] ?? {
		collections : [],
		createdAt   : new Date().toISOString(),
		fileName    : fileName,
		filePath    : libraryPath,
		hash        : hash,
		modNames    : [],
		size        : fileStat.size,
		sources     : [],
		versions    : [],
	}

	stepStartedAt = performance.now()
	const modHubCategoryPath = Array.isArray(metadata.modHubCategoryPath) ? metadata.modHubCategoryPath.join(' > ') : ''
	const nextRecord = {
		...existingRecord,
		collections : uniqueCleanArray([...(existingRecord.collections ?? []), metadata.collectionName]),
		equipmentSpecs : mergeEquipmentSpecs(existingRecord.equipmentSpecs ?? {}, metadata.equipmentSpecs ?? {}),
		fileName : normalizedModName !== '' || (typeof metadata.fileName === 'string' && metadata.fileName.trim() !== '')
			? fileName
			: (existingRecord.fileName ?? fileName),
		filePath    : libraryPath,
		gameVersions : uniqueCleanNumberArray([...(existingRecord.gameVersions ?? []), metadata.gameVersion]),
		hash         : hash,
		itemBrands   : uniqueCleanArray([...(existingRecord.itemBrands ?? []), ...(metadata.itemBrands ?? [])]),
		itemCategories : uniqueCleanArray([...(existingRecord.itemCategories ?? []), ...(metadata.itemCategories ?? [])]),
		authors      : uniqueCleanArray([...(existingRecord.authors ?? []), metadata.author]),
		mapConfigFiles : uniqueCleanArray([...(existingRecord.mapConfigFiles ?? []), metadata.mapConfigFile]),
		modHubCategories : uniqueCleanArray([...(existingRecord.modHubCategories ?? []), metadata.modHubCategory]),
		modHubCategoryPaths : uniqueCleanArray([...(existingRecord.modHubCategoryPaths ?? []), modHubCategoryPath]),
		modHubIDs      : uniqueCleanArray([...(existingRecord.modHubIDs ?? []), metadata.modHubID === null || typeof metadata.modHubID === 'undefined' ? null : metadata.modHubID.toString()]),
		modHubReleasedDates : uniqueCleanArray([...(existingRecord.modHubReleasedDates ?? []), metadata.modHubReleased]),
		modHubScreenshots : mergeModHubScreenshots([existingRecord.modHubScreenshots ?? [], metadata.modHubScreenshots ?? []]),
		modHubVersions : uniqueCleanArray([...(existingRecord.modHubVersions ?? []), metadata.modHubVersion]),
		modIcon     : metadata.modIcon ?? existingRecord.modIcon ?? null,
		modNames    : normalizedVaultModNames([metadata.modName, ...(existingRecord.modNames ?? [])]),
		modTypes    : uniqueCleanArray([...(existingRecord.modTypes ?? []), ...(metadata.modTypes ?? [])]),
		scriptFiles : Math.max(existingRecord.scriptFiles ?? 0, metadata.scriptFiles ?? 0),
		size        : fileStat.size,
		sources     : uniqueCleanArray([...(existingRecord.sources ?? []), metadata.source]),
		sourceURL   : metadata.sourceURL ?? existingRecord.sourceURL ?? null,
		storeItemPreviews : mergeStoreItemPreviews([existingRecord.storeItemPreviews ?? [], metadata.storeItemPreviews ?? []]),
		storeItems  : Math.max(existingRecord.storeItems ?? 0, metadata.storeItems ?? 0),
		storeItemTypes : uniqueCleanArray([...(existingRecord.storeItemTypes ?? []), ...(metadata.storeItemTypes ?? [])]
			.map((value) => cleanStoreItemTypeLabel(value))),
		updatedAt   : existingRecord.updatedAt ?? new Date().toISOString(),
		versions    : uniqueCleanArray([...(existingRecord.versions ?? []), metadata.version]),
	}

	if ( typeof originalRecord === 'object' && originalRecord !== null && recordsMatchWithoutUpdatedAt(nextRecord, originalRecord) ) {
		records[hash] = originalRecord
		incrementPerformanceStat(timingStats, 'registerRecordSkips')
	} else {
		trackChangedRecordFields(timingStats, hash, nextRecord, originalRecord)
		records[hash] = {
			...nextRecord,
			updatedAt : new Date().toISOString(),
		}
		incrementPerformanceStat(timingStats, 'registerRecordChanges')
	}
	addPerformanceStat(timingStats, 'registerMergeMS', performance.now() - stepStartedAt)

	if ( deferStore ) {
		incrementPerformanceStat(timingStats, 'registerStoreDefers')
	} else {
		stepStartedAt = performance.now()
		serveIPC.storeLibrary.set('records', records)
		addPerformanceStat(timingStats, 'registerStoreMS', performance.now() - stepStartedAt)
	}

	if ( deferInvalidate ) {
		incrementPerformanceStat(timingStats, 'registerInvalidateDefers')
	} else {
		stepStartedAt = performance.now()
		invalidateModLibrarySummary()
		addPerformanceStat(timingStats, 'registerInvalidateMS', performance.now() - stepStartedAt)
	}
	addPerformanceStat(timingStats, 'registerTotalMS', performance.now() - registerStartedAt)
	incrementPerformanceStat(timingStats, 'registerCalls')

	return {
		fileName,
		hash,
		libraryPath,
		size : fileStat.size,
	}
}

function findCachedModLibraryFile(metadata = {}, recordsOverride = null) {
	const startedAt = performance.now()
	try { return findCachedModLibraryMatch(metadata, recordsOverride) } finally {
		addPerformanceStat(modUpdateDiagnostics.getStore(), 'cacheLookupMS', performance.now() - startedAt)
	}
}

function findCachedModLibraryMatch(metadata = {}, recordsOverride = null) {
	const targetModName = normalizeVaultModName(metadata.modName)
	if ( targetModName === '' || typeof metadata.version !== 'string' ) { return null }

	const records = typeof recordsOverride === 'object' && recordsOverride !== null ? recordsOverride : getStoredModLibraryRecords()
	return Object.values(records).find((record) => {
		if ( typeof record?.filePath !== 'string' ) { return false }
		if ( !normalizedVaultModNames(record.modNames).includes(targetModName) ) { return false }
		if ( !Array.isArray(record.versions) || !record.versions.includes(metadata.version) ) { return false }
		if ( typeof metadata.sourceURL === 'string' && metadata.sourceURL !== '' && typeof record.sourceURL === 'string' && record.sourceURL !== metadata.sourceURL ) { return false }
		incrementPerformanceStat(modUpdateDiagnostics.getStore(), 'cacheFileChecks')
		return fs.existsSync(record.filePath)
	}) ?? null
}

function vaultNoteKey(modName) {
	if ( typeof modName !== 'string' ) { return '' }
	return modName.trim().toLocaleLowerCase()
}

function getVaultNotes() {
	const storedNotes = serveIPC.storeLibrary.get('notes', {})
	return typeof storedNotes === 'object' && storedNotes !== null && !Array.isArray(storedNotes) ? storedNotes : {}
}

function getVaultTags() {
	const storedTags = serveIPC.storeLibrary.get('tags', {})
	return typeof storedTags === 'object' && storedTags !== null && !Array.isArray(storedTags) ? storedTags : {}
}

function cleanVaultTags(tags) {
	if ( !Array.isArray(tags) ) { throw new Error('Tags must be a list.') }
	const cleanTags = []
	const seenTags = new Set()
	for ( const tag of tags ) {
		if ( typeof tag !== 'string' ) { continue }
		const cleanTag = tag.replace(/\s+/gu, ' ').trim()
		if ( cleanTag === '' ) { continue }
		if ( cleanTag.length > 40 ) { throw new Error('Tags cannot be longer than 40 characters.') }
		const tagKey = cleanTag.toLocaleLowerCase()
		if ( seenTags.has(tagKey) ) { continue }
		seenTags.add(tagKey)
		cleanTags.push(cleanTag)
		if ( cleanTags.length > 20 ) { throw new Error('A mod cannot have more than 20 custom tags.') }
	}
	return cleanTags
}

function saveVaultNote({ modName, note } = {}) {
	const noteKey = vaultNoteKey(modName)
	if ( noteKey === '' ) { throw new Error('The mod name is missing.') }
	if ( typeof note !== 'string' ) { throw new Error('The note is invalid.') }

	const cleanNote = note.trim()
	if ( cleanNote.length > 5000 ) { throw new Error('Notes cannot be longer than 5,000 characters.') }

	const notes = getVaultNotes()
	if ( cleanNote === '' ) {
		delete notes[noteKey]
	} else {
		notes[noteKey] = {
			modName,
			note      : cleanNote,
			updatedAt : new Date().toISOString(),
		}
	}
	serveIPC.storeLibrary.set('notes', notes)
	invalidateModLibrarySummary()

	return {
		key    : noteKey,
		record : notes[noteKey] ?? null,
	}
}

function saveVaultTags({ modName, tags } = {}) {
	const tagKey = vaultNoteKey(modName)
	if ( tagKey === '' ) { throw new Error('The mod name is missing.') }

	const cleanTags = cleanVaultTags(tags)
	const storedTags = getVaultTags()
	if ( cleanTags.length === 0 ) {
		delete storedTags[tagKey]
	} else {
		storedTags[tagKey] = {
			modName,
			tags      : cleanTags,
			updatedAt : new Date().toISOString(),
		}
	}
	serveIPC.storeLibrary.set('tags', storedTags)
	invalidateModLibrarySummary()

	return {
		key    : tagKey,
		record : storedTags[tagKey] ?? null,
	}
}

function currentVaultCollectionNames() {
	return new Set([...serveIPC.modCollect.collections]
		.map((collectionKey) => serveIPC.modCollect.mapCollectionToName(collectionKey) ?? collectionKey)
		.filter((collectionName) => typeof collectionName === 'string' && collectionName !== ''))
}

function currentVaultCollectionNamesByModName() {
	const collectionNamesByModName = new Map()
	for ( const collectionKey of serveIPC.modCollect.collections ) {
		const collectionName = serveIPC.modCollect.mapCollectionToName(collectionKey) ?? collectionKey
		if ( typeof collectionName !== 'string' || collectionName === '' ) { continue }

		for ( const modRecord of serveIPC.modCollect.getModListFromCollection(collectionKey) ) {
			const modName = normalizeVaultModName(modRecord?.fileDetail?.shortName)
			if ( modName === '' ) { continue }
			const lookupName = modName.toLocaleLowerCase()
			if ( !collectionNamesByModName.has(lookupName) ) { collectionNamesByModName.set(lookupName, new Set()) }
			collectionNamesByModName.get(lookupName).add(collectionName)
		}
	}
	return collectionNamesByModName
}

const MOD_LIBRARY_DEFAULT_RETENTION_COUNT = 3
const MOD_LIBRARY_MAX_RETENTION_COUNT = 10

function getModLibraryRetentionCount() {
	const storedCount = Number.parseInt(serveIPC.storeLibrary.get('retentionVersionCount', MOD_LIBRARY_DEFAULT_RETENTION_COUNT), 10)
	return Number.isInteger(storedCount) ? Math.min(MOD_LIBRARY_MAX_RETENTION_COUNT, Math.max(1, storedCount)) : MOD_LIBRARY_DEFAULT_RETENTION_COUNT
}

function modLibraryRetentionIdentity(entry) {
	const modName = entry.modNames?.[0] ?? path.parse(entry.fileName ?? '').name
	return normalizeVaultModName(modName).toLocaleLowerCase()
}

function compareModLibraryRetentionEntries(left, right) {
	const leftVersion = newestKnownVersion(left.versions)
	const rightVersion = newestKnownVersion(right.versions)
	const versionComparison = compareModVersions(leftVersion, rightVersion)
	if ( !Number.isNaN(versionComparison) && versionComparison !== 0 ) { return versionComparison * -1 }
	return (right.updatedAt ?? right.createdAt ?? '').localeCompare(left.updatedAt ?? left.createdAt ?? '')
}

function modLibraryRetentionInfo({ fileExists, isCurrent, isRetained, isUsed, keepPinned, retentionCount, sources } = {}) {
	const cleanSources = Array.isArray(sources) ? sources : []
	const hasRollbackCurrent = cleanSources.includes('Rollback current')

	if ( !fileExists ) {
		return {
			cleanupEligible : false,
			retentionLabel  : 'Record only',
			retentionReason : 'The Vault record exists, but the ZIP file is missing. Cleanup will not delete anything for this row.',
			retentionStatus : 'record-only',
		}
	}

	if ( keepPinned ) {
		return {
			cleanupEligible : false,
			retentionLabel  : 'Kept',
			retentionReason : isCurrent ?
				'Protected because you marked this Vault ZIP to keep. This exact ZIP is also currently present in a monitored collection.' :
				'Protected because you marked this Vault ZIP to keep.',
			retentionStatus : 'protected',
		}
	}

	if ( isCurrent ) {
		return {
			cleanupEligible : false,
			retentionLabel  : 'Current',
			retentionReason : 'Protected because this exact ZIP is currently present in a monitored collection.',
			retentionStatus : 'protected',
		}
	}

	if ( hasRollbackCurrent ) {
		return {
			cleanupEligible : false,
			retentionLabel  : 'Protected',
			retentionReason : 'Protected because this ZIP is marked as the current rollback copy for a live mod.',
			retentionStatus : 'protected',
		}
	}

	if ( isUsed ) {
		return {
			cleanupEligible : false,
			retentionLabel  : 'Protected',
			retentionReason : 'Protected because collection history or rollback records still point to this ZIP.',
			retentionStatus : 'protected',
		}
	}

	if ( isRetained ) {
		return {
			cleanupEligible : false,
			retentionLabel  : 'Retained',
			retentionReason : `Protected by the retention policy because this is one of the newest ${retentionCount} stored version${retentionCount === 1 ? '' : 's'} of this mod.`,
			retentionStatus : 'protected',
		}
	}

	return {
		cleanupEligible : true,
		retentionLabel  : 'Cleanable',
		retentionReason : `Older than the newest ${retentionCount} stored version${retentionCount === 1 ? '' : 's'} and not current, kept, rollback-protected, or history-referenced.`,
		retentionStatus : 'cleanable',
	}
}

function getModLibraryEntries({ verifyFiles = true } = {}) {
	const startedAt = performance.now()
	const records = getRawStoredModLibraryRecords()
	logPerformanceDuration('Vault raw records read', startedAt, `records=${Object.keys(records).length.toString()} verifyFiles=${verifyFiles.toString()}`)
	const prepareStartedAt = performance.now()
	const historyEntries = serveIPC.storeHistory.get('entries', [])
	const currentCollectionNames = currentVaultCollectionNames()
	const currentCollectionsByModName = currentVaultCollectionNamesByModName()
	const cachedModHubMetadata = getModHubMetadataSnapshot()
	const savedIDsByNormalizedName = modHubSavedIDsByNormalizedName(records)
	const retentionCount = getModLibraryRetentionCount()
	const usedHashes = new Set(historyEntries.flatMap((entry) => [entry.backupHash, entry.currentHash]).filter((value) => typeof value === 'string'))
	const usedPaths = new Set(historyEntries.flatMap((entry) => [entry.backupPath, entry.currentLibraryPath]).filter((value) => typeof value === 'string'))
	let modHubStateTotalMS = 0
	let entryObjectTotalMS = 0
	const baseEntries = Object.entries(records)
		// eslint-disable-next-line complexity
		.map(([recordHash, record]) => {
			const entryStartedAt = performance.now()
			const hasFilePath = typeof record?.filePath === 'string'
			const fileExists = hasFilePath && (!verifyFiles || fs.existsSync(record.filePath))
			const size = verifyFiles && fileExists ? fs.statSync(record.filePath).size : (record.size ?? 0)
			const modHubStartedAt = performance.now()
			const modHubState = modHubStateForLibraryRecord(record, savedIDsByNormalizedName, cachedModHubMetadata)
			modHubStateTotalMS += performance.now() - modHubStartedAt
			const hash = record.hash ?? recordHash
			const keepPinned = record.keepPinned === true
			const sources = Array.isArray(record.sources) ? record.sources : []
			const isUsed = usedHashes.has(hash) || usedPaths.has(record.filePath)
			const collections = Array.isArray(record.collections) ? record.collections.filter((collectionName) => currentCollectionNames.has(collectionName)) : []
			const modNames = normalizedVaultModNames(Array.isArray(record.modNames) && record.modNames.length !== 0 ? record.modNames : record.fileName)
			const savedSourceURL = modNames.map((modName) => serveIPC.storeSites.get(modName, '')).find((sourceURL) => sourceURL !== '') ?? ''
			const currentCollections = uniqueCleanArray(normalizedVaultModNames([
				...(Array.isArray(record.modNames) ? record.modNames : []),
				record.fileName,
			]).flatMap((modName) => [...(currentCollectionsByModName.get(modName.toLocaleLowerCase()) ?? [])]))
			const entry = {
				collectionFilterNames : uniqueCleanArray([...collections, ...currentCollections]),
				collections,
				createdAt    : record.createdAt ?? null,
				currentCollections,
				equipmentSpecs : safeEquipmentSpecs(record.equipmentSpecs),
				fileExists   : fileExists,
				fileName     : record.fileName ?? path.basename(record.filePath ?? ''),
				filePath     : record.filePath ?? null,
				gameVersions : Array.isArray(record.gameVersions) ? record.gameVersions : [],
				hash         : hash,
				isCurrent    : collections.length !== 0,
				isUsed       : isUsed,
				itemBrands   : Array.isArray(record.itemBrands) ? record.itemBrands : [],
				itemCategories : Array.isArray(record.itemCategories) ? record.itemCategories : [],
				authors      : Array.isArray(record.authors) ? record.authors : [],
				keepPinned   : keepPinned,
				mapConfigFiles : Array.isArray(record.mapConfigFiles) ? record.mapConfigFiles : [],
				modHubCategories : Array.isArray(record.modHubCategories) ? record.modHubCategories : [],
				modHubCategoryPaths : Array.isArray(record.modHubCategoryPaths) ? record.modHubCategoryPaths : [],
				modHubIDs      : Array.isArray(record.modHubIDs) ? record.modHubIDs : [],
				modHubLatestVersion : modHubState.latestVersion,
				modHubMatchConfidence : modHubState.confidence,
				modHubMatchMethod : modHubState.method,
				modHubReleasedDates : Array.isArray(record.modHubReleasedDates) ? record.modHubReleasedDates : [],
				modHubScreenshots : Array.isArray(record.modHubScreenshots) ? record.modHubScreenshots : [],
				modHubStatus   : modHubState.status,
				modHubURL      : modHubState.url,
				modHubVersions : Array.isArray(record.modHubVersions) ? record.modHubVersions : [],
				modIcon      : record.modIcon ?? null,
				modNames,
				modTypes     : Array.isArray(record.modTypes) ? record.modTypes : [],
				scriptFiles  : Number.isFinite(record.scriptFiles) ? record.scriptFiles : 0,
				size         : size,
				sources      : sources,
				sourceURL    : savedSourceURL !== '' ? savedSourceURL : record.sourceURL ?? null,
				storeItemPreviews : Array.isArray(record.storeItemPreviews) ? record.storeItemPreviews : [],
				storeItems   : Number.isFinite(record.storeItems) ? record.storeItems : 0,
				storeItemTypes : Array.isArray(record.storeItemTypes) ?
					record.storeItemTypes.map((value) => cleanStoreItemTypeLabel(value)).filter((value) => value !== '') : [],
				updatedAt    : record.updatedAt ?? null,
				updateChecks  : typeof record.updateChecks === 'object' && record.updateChecks !== null && !Array.isArray(record.updateChecks) ? record.updateChecks : {},
				versions     : Array.isArray(record.versions) ? record.versions : [],
			}
			entryObjectTotalMS += performance.now() - entryStartedAt
			return entry
		})
	logPerformanceDuration('Vault base entries prepare', prepareStartedAt, `entries=${baseEntries.length.toString()} verifyFiles=${verifyFiles.toString()}`)
	serveIPC.log.info('performance', `Vault base entries internals modHubState=${modHubStateTotalMS.toFixed(1)} ms entryObjects=${entryObjectTotalMS.toFixed(1)} ms`)

	const retentionStartedAt = performance.now()
	const retentionGroups = new Map()
	for ( const entry of baseEntries.filter((candidate) => candidate.fileExists) ) {
		const identity = modLibraryRetentionIdentity(entry)
		if ( !retentionGroups.has(identity) ) { retentionGroups.set(identity, []) }
		retentionGroups.get(identity).push(entry)
	}
	const retainedHashes = new Set([...retentionGroups.values()]
		.flatMap((entries) => entries.toSorted(compareModLibraryRetentionEntries).slice(0, retentionCount).map((entry) => entry.hash)))

	const entries = baseEntries
		.map((entry) => {
			const retentionInfo = modLibraryRetentionInfo({
				fileExists     : entry.fileExists,
				isCurrent      : entry.isCurrent,
				isRetained     : retainedHashes.has(entry.hash),
				isUsed         : entry.isUsed,
				keepPinned     : entry.keepPinned,
				retentionCount,
				sources        : entry.sources,
			})
			return {
				...entry,
				cleanupEligible : retentionInfo.cleanupEligible,
				retentionLabel  : retentionInfo.retentionLabel,
				retentionReason : retentionInfo.retentionReason,
				retentionStatus : retentionInfo.retentionStatus,
			}
		})
		.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
	logPerformanceDuration('Vault retention/status prepare', retentionStartedAt, `entries=${baseEntries.length.toString()}`)
	return entries
}

function getModLibraryCleanupPreview(entries = getModLibraryEntries()) {
	const cleanupEntries = entries
		.filter((entry) => entry.cleanupEligible)
		.map((entry) => ({
			collections : entry.collections,
			fileName    : entry.fileName,
			hash        : entry.hash,
			modName     : entry.modNames[0] ?? entry.fileName,
			retentionReason : entry.retentionReason,
			size        : entry.size,
			sources     : entry.sources,
			updatedAt   : entry.updatedAt,
			versions    : entry.versions,
		}))

	return {
		count : cleanupEntries.length,
		entries : cleanupEntries,
		totalSize : cleanupEntries.reduce((sum, entry) => sum + entry.size, 0),
	}
}

async function cleanupUnusedModLibraryFiles({ hashes } = {}) {
	return withVaultMutation(() => cleanupUnusedModLibraryFilesImpl({ hashes }))
}

async function cleanupUnusedModLibraryFilesImpl({ hashes } = {}) {
	if ( !Array.isArray(hashes) || hashes.length === 0 ) { throw new Error('No unused Vault ZIPs were selected for cleanup.') }

	const selectedHashes = uniqueCleanArray(hashes)
	const records = getStoredModLibraryRecords()
	const cleanupEntries = new Map(getModLibraryEntries().filter((entry) => entry.cleanupEligible).map((entry) => [entry.hash, entry]))
	const filesRoot = modLibraryFilesFolder()
	const deleted = []
	const skipped = []
	const errors = []

	for ( const hash of selectedHashes ) {
		const entry = cleanupEntries.get(hash)
		const record = records[hash]
		if ( typeof entry === 'undefined' || typeof record === 'undefined' ) {
			skipped.push({ hash, reason : 'This Vault ZIP is protected, missing, or no longer eligible for cleanup.' })
			continue
		}
		if ( typeof record.filePath !== 'string' || !isPathInsideFolder(record.filePath, filesRoot) ) {
			skipped.push({ hash, reason : 'The stored path is outside the managed Vault files folder.' })
			continue
		}

		try {
			// Keep destructive file operations sequential so each eligibility check remains meaningful.
			// eslint-disable-next-line no-await-in-loop
			await fsPromise.rm(record.filePath, { force : false })
			addCollectionHistoryEntry({
				action       : 'vault_cleanup_deleted',
				cleanupHash  : hash,
				cleanupSize  : entry.size,
				fileName     : entry.fileName,
				modName      : entry.modName,
				source       : 'Vault cleanup',
				targetPath   : record.filePath,
			})
			delete records[hash]
			deleted.push({
				fileName : entry.fileName,
				hash,
				size : entry.size,
			})
			const parentFolder = path.dirname(record.filePath)
			if ( isPathInsideFolder(parentFolder, filesRoot) ) {
				// eslint-disable-next-line no-await-in-loop
				await fsPromise.rmdir(parentFolder).catch(() => {})
			}
		} catch (err) {
			errors.push({
				fileName : entry.fileName,
				hash,
				error : err.message,
			})
		}
	}

	serveIPC.storeLibrary.set('records', records)
	invalidateModLibrarySummary()

	return {
		deleted,
		errors,
		ok : errors.length === 0,
		recoveredSize : deleted.reduce((sum, entry) => sum + entry.size, 0),
		skipped,
		summary : getModLibrarySummary(),
	}
}

function setModLibraryKeepPinned({ hash, keepPinned } = {}) {
	if ( directImportVaultRoot !== null ) { throw new Error('Wait for the ModHub download run to finish before changing the keep setting.') }
	if ( typeof hash !== 'string' || hash === '' ) { throw new Error('No Vault ZIP was selected.') }

	const records = getStoredModLibraryRecords()
	const record = records[hash]
	if ( typeof record === 'undefined' ) { throw new Error('Vault ZIP record could not be found.') }

	records[hash] = {
		...record,
		keepPinned : keepPinned === true,
		updatedAt  : new Date().toISOString(),
	}
	serveIPC.storeLibrary.set('records', records)
	invalidateModLibrarySummary()
	const entries = getModLibraryEntries()

	return {
		cleanup : getModLibraryCleanupPreview(entries),
		entry : entries.find((candidate) => candidate.hash === hash) ?? null,
		ok : true,
	}
}

function setModLibraryRetentionCount({ count } = {}) {
	const retentionCount = Number.parseInt(count, 10)
	if ( !Number.isInteger(retentionCount) || retentionCount < 1 || retentionCount > MOD_LIBRARY_MAX_RETENTION_COUNT ) {
		throw new Error(`Choose a retention count between 1 and ${MOD_LIBRARY_MAX_RETENTION_COUNT}.`)
	}

	serveIPC.storeLibrary.set('retentionVersionCount', retentionCount)
	invalidateModLibrarySummary()
	return {
		ok      : true,
		summary : getModLibrarySummary(),
	}
}

function modLibrarySummaryForEntries(entries) {
	return {
		cleanup    : getModLibraryCleanupPreview(entries),
		entries,
		folder     : modLibraryFolder(),
		gameVersions : supportedModLibraryGameVersions(),
		notes      : getVaultNotes(),
		retentionPolicy : {
			maximum : MOD_LIBRARY_MAX_RETENTION_COUNT,
			versionCount : getModLibraryRetentionCount(),
		},
		tags       : getVaultTags(),
		totalCount : entries.length,
		totalSize  : entries.reduce((sum, entry) => sum + entry.size, 0),
		usedCount  : entries.filter((entry) => entry.isUsed).length,
	}
}

function writeModLibraryIndex(gameKey, summary) {
	fs.mkdirSync(modLibraryIndexFolder(), { recursive : true })
	fs.writeFileSync(modLibraryIndexFilePath(gameKey), JSON.stringify({
		revision : modLibraryIndexRevision,
		schema  : MOD_LIBRARY_INDEX_SCHEMA,
		summary,
		writtenAt : new Date().toISOString(),
	}))
}

function readModLibraryIndex(gameKey) {
	try {
		const payload = JSON.parse(fs.readFileSync(modLibraryIndexFilePath(gameKey)))
		if (
			payload?.schema !== MOD_LIBRARY_INDEX_SCHEMA ||
			payload?.revision !== modLibraryIndexRevision ||
			typeof payload?.summary !== 'object' ||
			payload.summary === null
		) {
			return null
		}
		return payload.summary
	} catch {
		return null
	}
}

function getModLibraryIndexEntrySnapshot() {
	if ( modLibraryIndexEntrySnapshot !== null ) { return modLibraryIndexEntrySnapshot }

	const startedAt = performance.now()
	modLibraryIndexEntrySnapshot = getModLibraryEntries({ verifyFiles : false })
	logPerformanceDuration('Vault entry snapshot build', startedAt, `records=${modLibraryIndexEntrySnapshot.length.toString()}`)
	return modLibraryIndexEntrySnapshot
}

function buildModLibraryIndex(gameKey, entries) {
	const startedAt = performance.now()
	const sourceEntries = entries ?? getModLibraryIndexEntrySnapshot()
	const gameEntries = sourceEntries.filter((entry) => modLibraryEntryMatchesGameKey(entry, gameKey))
	const summary = modLibrarySummaryForEntries(gameEntries)
	modLibrarySummaryCache.set(gameKey, summary)
	if ( gameKey !== 'all' && gameEntries.length === sourceEntries.length ) {
		modLibrarySummaryCache.set('all', summary)
	}
	writeModLibraryIndex(gameKey, summary)
	serveIPC.log.info('performance', `Built Vault index ${gameKey} for ${gameEntries.length} of ${sourceEntries.length} stored ZIPs in ${(performance.now() - startedAt).toFixed(1)} ms`)
	return summary
}

function warmModLibraryIndex(gameKey) {
	const startedAt = performance.now()
	try {
		const cachedSummary = modLibrarySummaryCache.get(gameKey)
		if ( typeof cachedSummary !== 'undefined' ) {
			serveIPC.log.info('performance', `Vault index ${gameKey} already warm`)
			return cachedSummary
		}

		const diskSummary = readModLibraryIndex(gameKey)
		if ( diskSummary !== null ) {
			modLibrarySummaryCache.set(gameKey, diskSummary)
			logPerformanceDuration(`Vault index ${gameKey} warm-up from disk`, startedAt)
			return diskSummary
		}
		return buildModLibraryIndex(gameKey)
	} catch (err) {
		serveIPC.log.warning('performance', `Unable to warm Vault index ${gameKey}`, err)
		return null
	}
}

function scheduleNextModLibraryIdleIndex(delay = 10000) {
	clearTimeout(modLibraryIndexIdleTimer)
	modLibraryIndexIdleTimer = setTimeout(() => {
		modLibraryIndexIdleTimer = null
		if ( serveIPC.isProcessing ) {
			serveIPC.log.info('performance', 'Vault idle index warm-up deferred; mod folder scan is running')
			scheduleNextModLibraryIdleIndex(5000)
			return
		}
		const idleDelay = mainRendererIdleDelay()
		if ( idleDelay > 0 ) {
			serveIPC.log.info('performance', `Vault idle index warm-up deferred; main renderer active wait=${idleDelay.toFixed(0)} ms`)
			scheduleNextModLibraryIdleIndex(Math.max(2500, idleDelay))
			return
		}

		const nextGameKey = modLibraryIndexIdleQueue.shift()
		if ( typeof nextGameKey === 'undefined' ) {
			modLibraryIndexEntrySnapshot = null
			return
		}
		serveIPC.log.info('performance', `Starting idle Vault index warm-up for ${nextGameKey}`)
		warmModLibraryIndex(nextGameKey)
		if ( modLibraryIndexIdleQueue.length !== 0 ) {
			scheduleNextModLibraryIdleIndex(10000)
		} else {
			modLibraryIndexEntrySnapshot = null
			serveIPC.log.info('performance', 'Vault index warm-up queue completed')
		}
	}, delay)
}

function scheduleModLibraryIndexesAfterScan(delay = 2500) {
	clearTimeout(modLibraryIndexIdleTimer)
	modLibraryIndexIdleTimer = setTimeout(() => {
		modLibraryIndexIdleTimer = null
		if ( serveIPC.isProcessing ) {
			serveIPC.log.info('performance', 'Vault active-game index warm-up deferred; mod folder scan is running')
			scheduleModLibraryIndexesAfterScan(2500)
			return
		}
		const idleDelay = mainRendererIdleDelay()
		if ( idleDelay > 0 ) {
			serveIPC.log.info('performance', `Vault active-game index warm-up deferred; main renderer active wait=${idleDelay.toFixed(0)} ms`)
			scheduleModLibraryIndexesAfterScan(Math.max(2500, idleDelay))
			return
		}

		if ( modLibraryIndexWarmupStarted ) { return }
		modLibraryIndexWarmupStarted = true
		const activeGameKey = modLibraryRequestedGameKey(null)
		serveIPC.log.info('performance', `Starting active-game Vault index warm-up for ${activeGameKey}`)
		warmModLibraryIndex(activeGameKey)
		modLibraryIndexIdleQueue = populatedModLibraryIndexGameKeys(getModLibraryIndexEntrySnapshot())
			.filter((gameKey) => typeof modLibrarySummaryCache.get(gameKey) === 'undefined')
			.filter((gameKey) => gameKey !== activeGameKey)
		serveIPC.log.info('performance', `Vault idle index warm-up queue prepared keys=${modLibraryIndexIdleQueue.join(',') || 'none'}`)
		scheduleNextModLibraryIdleIndex(10000)
	}, delay)
}

function getModLibrarySummary(gameVersion = null) {
	const gameKey = modLibraryRequestedGameKey(gameVersion)
	const cachedSummary = modLibrarySummaryCache.get(gameKey)
	if ( typeof cachedSummary !== 'undefined' ) { return modLibrarySummaryWithActiveGame(cachedSummary, gameKey) }

	const diskSummary = readModLibraryIndex(gameKey)
	if ( diskSummary !== null ) {
		modLibrarySummaryCache.set(gameKey, diskSummary)
		return modLibrarySummaryWithActiveGame(diskSummary, gameKey)
	}

	buildModLibraryIndex(gameKey)
	return modLibrarySummaryWithActiveGame(modLibrarySummaryCache.get(gameKey) ?? modLibrarySummaryForEntries([]), gameKey)
}

function modLibrarySummaryWithActiveGame(summary, gameKey = 'all') {
	return {
		...summary,
		activeGameVersion : serveIPC.storeSet.get('game_version'),
		gameKey,
	}
}

async function getVaultCollections() {
	await serveIPC.modCollect.processPromise
	return [...serveIPC.modCollect.collections]
		.map((collectionKey) => ({
			key  : collectionKey,
			name : serveIPC.modCollect.mapCollectionToName(collectionKey) ?? collectionKey,
			path : serveIPC.modCollect.mapCollectionToFolder(collectionKey),
		}))
		.filter((collection) => typeof collection.path === 'string' && collection.path !== '')
		.sort((a, b) => a.name.localeCompare(b.name))
}

function vaultDetailTarget({ collections = [], fileName = '', hash = '', modName = '' } = {}) {
	if ( typeof hash === 'string' && hash !== '' ) { return `vault--${hash}` }

	const vaultRecord = getStoredModLibraryRecords()[hash]
	if ( typeof vaultRecord?.filePath === 'string' && fs.existsSync(vaultRecord.filePath) ) {
		return `vault--${hash}`
	}

	const preferredCollections = new Set(Array.isArray(collections) ? collections : [])
	const possibleNames = uniqueCleanArray([
		modName,
		typeof fileName === 'string' ? path.parse(fileName).name : '',
	])

	for ( const shortName of possibleNames ) {
		const matches = serveIPC.modCollect.shortNames[shortName]
		if ( !Array.isArray(matches) || matches.length === 0 ) { continue }

		const preferredMatch = matches.find(([collectionKey]) =>
			preferredCollections.has(serveIPC.modCollect.mapCollectionToName(collectionKey) ?? collectionKey)
		)
		const [collectionKey, modUUID] = preferredMatch ?? matches[0]
		return `${collectionKey}--${modUUID}`
	}

	return null
}

function dependencyLabel(dependency) {
	if ( typeof dependency === 'string' ) { return dependency }
	if ( typeof dependency !== 'object' || dependency === null ) { return '' }
	for ( const key of ['title', 'name', 'modName', 'fileName', 'shortName', 'id'] ) {
		if ( typeof dependency[key] === 'string' && dependency[key] !== '' ) { return dependency[key] }
	}
	return Object.values(dependency).find((value) => typeof value === 'string' && value !== '') ?? ''
}

function dependencyListForVaultHash(hash) {
	try {
		const [parsedRecord] = getVaultDetailRecord(hash)
		return uniqueCleanArray((parsedRecord?.modDesc?.depend ?? []).map((dependency) => dependencyLabel(dependency)))
	} catch {
		return []
	}
}

function noteWarningForVaultRecord(record, notes = null) {
	const noteKey = vaultNoteKey(record.modNames?.[0] ?? path.parse(record.fileName ?? '').name)
	const vaultNotes = notes ?? getVaultNotes()
	const note = vaultNotes[noteKey]?.note
	if ( typeof note !== 'string' || note.trim() === '' ) { return null }
	const conflictPattern = /\b(conflict|incompatible|crash|broken|avoid|problem|issue)\b/iu
	if ( !conflictPattern.test(note) ) { return null }
	return note
}

function collectionModIndex(collectionKey) {
	const collection = serveIPC.modCollect.allModList?.[collectionKey]
	if ( typeof collection?.mods !== 'object' ) { return new Map() }
	const modIndex = new Map()
	for ( const mod of Object.values(collection.mods) ) {
		const shortName = mod?.fileDetail?.shortName
		if ( typeof shortName === 'string' && shortName !== '' && !modIndex.has(shortName) ) {
			modIndex.set(shortName, mod)
		}
	}
	return modIndex
}

function folderFileNameSet(folderPath) {
	try {
		return new Set(fs.readdirSync(folderPath, { withFileTypes : true })
			.filter((entry) => entry.isFile())
			.map((entry) => entry.name.toLocaleLowerCase()))
	} catch {
		return null
	}
}

function sourceFileExists(record) {
	return typeof record.filePath === 'string' && fs.existsSync(record.filePath)
}

// eslint-disable-next-line complexity
function vaultCopyPreviewItem(record, hash, selectedCollection, { collectionMods = null, includeDependencies = true, notes = null, stats = null, targetFileNames = null } = {}) {
	const fileName = safeDownloadFileName(record.fileName ?? path.basename(record.filePath ?? ''))
	const modName = record.modNames?.[0] ?? path.basename(fileName, path.extname(fileName))
	const targetPath = path.join(selectedCollection.path, fileName)
	const targetExistsStartedAt = performance.now()
	const targetExists = targetFileNames instanceof Set ? targetFileNames.has(fileName.toLocaleLowerCase()) : fs.existsSync(targetPath)
	addPerformanceStat(stats, 'targetExistsMS', performance.now() - targetExistsStartedAt)
	const shortName = path.basename(fileName, path.extname(fileName))
	const existingMod = collectionMods instanceof Map ? (collectionMods.get(shortName) ?? null) : getCollectionModRecord(selectedCollection.key, shortName)
	const targetVersion = existingMod?.modDesc?.version ?? null
	const vaultVersion = newestKnownVersion(record.versions)
	const versionCompareStartedAt = performance.now()
	const versionComparison = typeof targetVersion === 'string' && typeof vaultVersion === 'string' ?
		compareModVersions(vaultVersion, targetVersion) :
		Number.NaN
	addPerformanceStat(stats, 'versionCompareMS', performance.now() - versionCompareStartedAt)
	const warnings = []
	const dependenciesStartedAt = performance.now()
	const dependencies = includeDependencies ? dependencyListForVaultHash(hash) : []
	addPerformanceStat(stats, 'dependenciesMS', performance.now() - dependenciesStartedAt)
	const noteCheckStartedAt = performance.now()
	const conflictNote = noteWarningForVaultRecord(record, notes)
	addPerformanceStat(stats, 'noteCheckMS', performance.now() - noteCheckStartedAt)
	const warningBuildStartedAt = performance.now()

	if ( targetExists ) {
		warnings.push(`${fileName} already exists in ${selectedCollection.name}; copying will replace it and save a backup first.`)
	}
	if ( !Number.isNaN(versionComparison) ) {
		if ( versionComparison < 0 ) {
			warnings.push(`Vault version ${vaultVersion} appears older than the collection version ${targetVersion}.`)
		} else if ( versionComparison === 0 && targetExists ) {
			warnings.push(`Vault version ${vaultVersion} appears to match the collection version already installed.`)
		} else if ( versionComparison > 0 && targetExists ) {
			warnings.push(`Vault version ${vaultVersion} appears newer than the installed version ${targetVersion}.`)
		}
	}
	if ( dependencies.length !== 0 ) {
		warnings.push(`Dependencies listed: ${dependencies.join(', ')}.`)
	}
	if ( conflictNote !== null ) {
		warnings.push('This mod has a Vault note mentioning a possible conflict or issue.')
	}
	addPerformanceStat(stats, 'warningBuildMS', performance.now() - warningBuildStartedAt)

	return {
		conflictNote,
		dependencies,
		fileName,
		hash,
		modName,
		ok : true,
		targetExists,
		targetPath,
		targetVersion,
		vaultVersion,
		versionComparison : Number.isNaN(versionComparison) ? null : versionComparison,
		warnings,
	}
}

async function previewVaultCopyToCollection({ collectionKey, hashes, includeDependencies = true } = {}) {
	const previewStartedAt = performance.now()
	let availableCollectionsMs = 0
	let collectionIndexMs = 0
	let itemBuildMs = 0
	let notesLoadMs = 0
	let recordLookupMs = 0
	let sourceExistsMs = 0
	let previewItemMs = 0
	let targetFileNamesMs = 0
	let selectedCollectionName = ''
	let itemCount = 0
	if ( typeof collectionKey !== 'string' || collectionKey === '' ) { throw new Error('No collection was selected.') }
	if ( !Array.isArray(hashes) || hashes.length === 0 ) { throw new Error('No Vault ZIPs were selected.') }

	const availableCollectionsStartedAt = performance.now()
	const availableCollections = await getVaultCollections()
	availableCollectionsMs = performance.now() - availableCollectionsStartedAt
	const selectedCollection = availableCollections.find((collection) => collection.key === collectionKey)
	if ( typeof selectedCollection === 'undefined' ) { throw new Error('The selected collection is no longer available.') }
	selectedCollectionName = selectedCollection.name

	const collectionIndexStartedAt = performance.now()
	const collectionMods = collectionModIndex(selectedCollection.key)
	collectionIndexMs = performance.now() - collectionIndexStartedAt
	const targetFileNamesStartedAt = performance.now()
	const targetFileNames = folderFileNameSet(selectedCollection.path)
	targetFileNamesMs = performance.now() - targetFileNamesStartedAt
	const records = getStoredModLibraryRecords()
	const notesLoadStartedAt = performance.now()
	const notes = getVaultNotes()
	notesLoadMs = performance.now() - notesLoadStartedAt
	const previewItemStats = {}
	const itemBuildStartedAt = performance.now()
	const items = uniqueCleanArray(hashes).map((hash) => {
		const recordLookupStartedAt = performance.now()
		const record = records[hash]
		recordLookupMs += performance.now() - recordLookupStartedAt
		if ( typeof record === 'undefined' ) {
			return {
				error : 'Vault ZIP record could not be found.',
				hash,
				ok : false,
				warnings : ['Vault ZIP record could not be found.'],
			}
		}
		const sourceExistsStartedAt = performance.now()
		const exists = sourceFileExists(record)
		sourceExistsMs += performance.now() - sourceExistsStartedAt
		if ( !exists ) {
			return {
				error : 'Vault ZIP file could not be found on disk.',
				fileName : record.fileName ?? hash,
				hash,
				ok : false,
				warnings : ['Vault ZIP file could not be found on disk.'],
			}
		}
		const previewItemStartedAt = performance.now()
		const previewItem = vaultCopyPreviewItem(record, hash, selectedCollection, { collectionMods, includeDependencies, notes, stats : previewItemStats, targetFileNames })
		previewItemMs += performance.now() - previewItemStartedAt
		return previewItem
	})
	itemBuildMs = performance.now() - itemBuildStartedAt
	itemCount = items.length
	logPerformanceDuration('Vault copy preview', previewStartedAt, `collection=${JSON.stringify(selectedCollectionName)} items=${itemCount.toString()}`)
	serveIPC.log.info('performance', [
		`Vault copy preview internals items=${itemCount.toString()}`,
		`collections=${availableCollectionsMs.toFixed(1)} ms`,
		`collectionIndex=${collectionIndexMs.toFixed(1)} ms`,
		`targetFiles=${targetFileNamesMs.toFixed(1)} ms`,
		`notes=${notesLoadMs.toFixed(1)} ms`,
		`items=${itemBuildMs.toFixed(1)} ms`,
		`recordLookup=${recordLookupMs.toFixed(1)} ms`,
		`sourceExists=${sourceExistsMs.toFixed(1)} ms`,
		`previewItems=${previewItemMs.toFixed(1)} ms`,
		`targetExists=${(previewItemStats.targetExistsMS ?? 0).toFixed(1)} ms`,
		`versionCompare=${(previewItemStats.versionCompareMS ?? 0).toFixed(1)} ms`,
		`dependencies=${(previewItemStats.dependenciesMS ?? 0).toFixed(1)} ms`,
		`noteCheck=${(previewItemStats.noteCheckMS ?? 0).toFixed(1)} ms`,
		`warnings=${(previewItemStats.warningBuildMS ?? 0).toFixed(1)} ms`,
		`targetFileSet=${targetFileNames instanceof Set ? targetFileNames.size.toString() : 'unavailable'}`,
	].join(' '))

	return {
		collectionName : selectedCollection.name,
		items,
		ok : items.every((item) => item.ok),
		warningCount : items.reduce((sum, item) => sum + (item.warnings?.length ?? 0), 0),
	}
}

async function copyVaultRecordToCollection(payload = {}) {
	return withVaultMutation(() => copyVaultRecordToCollectionImpl(payload))
}

// eslint-disable-next-line complexity
async function copyVaultRecordToCollectionImpl({
	collectionKey,
	deferFolderScan = false,
	deferLibraryUpdate = false,
	hash,
	historyEntries = null,
	overwrite = false,
	recordsSnapshot = null,
	selectedCollection = null,
} = {}) {
	const copyStartedAt = performance.now()
	const stats = {}
	let collectionName = ''
	let fileName = ''
	let targetExists = false
	let ok = false
	let needsOverwrite = false
	const measureSync = (key, operation) => {
		const startedAt = performance.now()
		try { return operation() } finally { addPerformanceStat(stats, key, performance.now() - startedAt) }
	}
	const measureAsync = async (key, operation) => {
		const startedAt = performance.now()
		try { return await operation() } finally { addPerformanceStat(stats, key, performance.now() - startedAt) }
	}

	try {
		if ( typeof hash !== 'string' || hash === '' ) { throw new Error('No vault ZIP was selected.') }
		if ( typeof collectionKey !== 'string' || collectionKey === '' ) { throw new Error('No collection was selected.') }

		const records = recordsSnapshot ?? measureSync('recordLookup', () => getStoredModLibraryRecords())
		const record = records[hash]
		if ( typeof record === 'undefined' ) { throw new Error('Vault ZIP record could not be found.') }
		if ( typeof record.filePath !== 'string' || !fs.existsSync(record.filePath) ) { throw new Error('Vault ZIP file could not be found on disk.') }

		const collection = selectedCollection ?? await measureAsync('collectionLookup', async () => {
			const availableCollections = await getVaultCollections()
			return availableCollections.find((candidate) => candidate.key === collectionKey)
		})
		if ( typeof collection === 'undefined' || collection === null ) { throw new Error('The selected collection is no longer available.') }

		collectionName = collection.name
		const collectionFolder = collection.path

		await measureAsync('targetFolder', async () => fsPromise.mkdir(collectionFolder, { recursive : true }))

		const sourceIntegrity = measureSync('sourceIntegrity', () => validateModZipIntegrity(record.filePath, { label : 'Vault ZIP' }))
		fileName = safeDownloadFileName(record.fileName ?? path.basename(record.filePath))
		const targetPath = path.join(collectionFolder, fileName)
		targetExists = measureSync('targetCheck', () => fs.existsSync(targetPath))
		if ( targetExists && !overwrite ) {
			needsOverwrite = true
			return {
				collectionName,
				fileName,
				needsOverwrite : true,
				ok             : false,
				targetPath,
			}
		}

		const targetModName = path.basename(fileName, path.extname(fileName))
		const existingMod = measureSync('existingModLookup', () => getCollectionModRecord(collectionKey, targetModName))
		const backupResult = targetExists ?
			await measureAsync('backup', async () => backupModToLibrary(targetPath, {
				collectionName,
				fileName,
				modName    : targetModName,
				source     : 'Collection',
				sourceURL  : record.sourceURL ?? null,
				version    : existingMod?.modDesc?.version ?? null,
			})) :
			{
				backupHash : null,
				backupPath : null,
				didBackup  : false,
			}

		await measureAsync('fileCopy', async () => fsPromise.copyFile(record.filePath, targetPath))
		const copiedIntegrity = measureSync('copiedIntegrity', () => validateModZipIntegrity(targetPath, { expectedVersion : sourceIntegrity.version, label : 'Copied collection ZIP' }))

		const historyEntry = {
			action             : 'vault_copied',
			backupHash         : backupResult.backupHash,
			backupPath         : backupResult.backupPath,
			collectionName,
			currentHash        : record.hash ?? hash,
			currentLibraryPath : record.filePath,
			currentVersion     : sourceIntegrity.version ?? (Array.isArray(record.versions) ? (record.versions[0] ?? null) : null),
			fileName,
			integrityChecked   : true,
			integrityVersion   : copiedIntegrity.version,
			modName            : record.modNames?.[0] ?? targetModName,
			previousVersion    : existingMod?.modDesc?.version ?? null,
			replacedExisting   : targetExists,
			source             : 'Vault',
			sourceURL          : record.sourceURL ?? null,
			targetPath,
		}
		measureSync('history', () => {
			if ( Array.isArray(historyEntries) ) {
				historyEntries.push(cleanCollectionHistoryEntry(historyEntry))
				return
			}
			addCollectionHistoryEntry(historyEntry)
		})

		measureSync('libraryUpdate', () => {
			const updatedRecords = deferLibraryUpdate ? records : getStoredModLibraryRecords()
			const updatedRecord = updatedRecords[hash]
			if ( typeof updatedRecord !== 'undefined' ) {
				updatedRecords[hash] = {
					...updatedRecord,
					collections : uniqueCleanArray([...(updatedRecord.collections ?? []), collectionName]),
					updatedAt   : new Date().toISOString(),
				}
				if ( !deferLibraryUpdate ) {
					serveIPC.storeLibrary.set('records', updatedRecords)
					invalidateModLibrarySummary()
				}
			}
		})

		measureSync('markDirty', () => funcLib.general.toggleFolderDirty())
		if ( !deferFolderScan ) {
			measureSync('folderScanDispatch', () => processModFolders(true))
		}

		ok = true
		return {
			backupHash : backupResult.backupHash,
			backupPath : backupResult.backupPath,
			collectionName,
			fileName,
			folderScanDeferred : deferFolderScan,
			ok : true,
			replacedExisting : targetExists,
			targetPath,
		}
	} finally {
		const phaseText = Object.entries(stats).map(([key, value]) => `${key}=${value.toFixed(1)}`).join(' ')
		logPerformanceDuration('Vault copy to collection', copyStartedAt, [
			`ok=${ok.toString()}`,
			`needsOverwrite=${needsOverwrite.toString()}`,
			`deferFolderScan=${deferFolderScan.toString()}`,
			`replaced=${targetExists.toString()}`,
			`collection=${JSON.stringify(collectionName)}`,
			`file=${JSON.stringify(fileName || hash)}`,
			phaseText,
		].filter((item) => item !== '').join(' '))
	}
}

async function copyVaultRecordsToCollectionBatch({ collectionKey, hashes, overwriteHashes = [], progressCallback = null } = {}) {
	return withVaultMutation(() => copyVaultRecordsToCollectionBatchImpl({ collectionKey, hashes, overwriteHashes, progressCallback }))
}

async function copyVaultRecordsToCollectionBatchImpl({ collectionKey, hashes, overwriteHashes = [], progressCallback = null } = {}) {
	const startedAt = performance.now()
	if ( typeof collectionKey !== 'string' || collectionKey === '' ) { throw new Error('No collection was selected.') }
	if ( !Array.isArray(hashes) || hashes.length === 0 ) { throw new Error('No Vault ZIPs were selected.') }

	const cleanHashes = uniqueCleanArray(hashes)
	const overwriteHashSet = new Set(uniqueCleanArray(overwriteHashes))
	const records = getStoredModLibraryRecords()
	const collections = await getVaultCollections()
	const selectedCollection = collections.find((collection) => collection.key === collectionKey)
	if ( typeof selectedCollection === 'undefined' ) { throw new Error('The selected collection is no longer available.') }

	const historyEntries = []
	const results = []
	let copiedSoFar = 0
	const emitProgress = (fileName = '') => {
		if ( typeof progressCallback !== 'function' ) { return }
		const current = results.length
		const total = cleanHashes.length
		const value = total === 0 ? 0 : (current / total) * 100
		progressCallback({
			copied : copiedSoFar,
			current,
			fileName,
			label : `Copying ${current} / ${total} selected Vault ZIP${total === 1 ? '' : 's'}...`,
			total,
			value,
		})
	}
	emitProgress()
	for ( const hash of cleanHashes ) {
		try {
			// eslint-disable-next-line no-await-in-loop -- File copies are serialized to avoid overlapping writes/backups in the same collection folder.
			const result = await copyVaultRecordToCollection({
				collectionKey,
				deferFolderScan   : true,
				deferLibraryUpdate : true,
				hash,
				historyEntries,
				overwrite         : overwriteHashSet.has(hash),
				recordsSnapshot   : records,
				selectedCollection,
			})
			results.push({ hash, ...result })
			if ( result.ok === true ) { copiedSoFar++ }
			emitProgress(result.fileName ?? hash)
		} catch (err) {
			const record = records[hash]
			results.push({
				error    : err.message,
				fileName : record?.fileName ?? hash,
				hash,
				ok       : false,
			})
			emitProgress(record?.fileName ?? hash)
		}
	}

	if ( historyEntries.length !== 0 ) {
		addCollectionHistoryEntries(historyEntries)
	}
	serveIPC.storeLibrary.set('records', records)
	invalidateModLibrarySummary()

	const copiedCount = results.filter((result) => result.ok === true).length
	const scanResult = copiedCount === 0 ? { ok : true, skipped : true } : finishDeferredVaultCollectionCopyScan({ collectionKey, copiedCount })
	logPerformanceDuration('Vault bulk copy backend', startedAt, `collection=${JSON.stringify(selectedCollection.name)} selected=${cleanHashes.length.toString()} copied=${copiedCount.toString()} history=${historyEntries.length.toString()}`)
	return {
		collectionName : selectedCollection.name,
		copiedCount,
		ok : results.every((result) => result.ok === true),
		results,
		scanResult,
	}
}

function finishDeferredVaultCollectionCopyScan({ collectionKey = '', copiedCount = 0 } = {}) {
	const startedAt = performance.now()
	funcLib.general.toggleFolderDirty()
	processModFolders(true)
	logPerformanceDuration('Vault bulk copy deferred folder scan dispatch', startedAt, `collectionKey=${JSON.stringify(collectionKey)} copied=${copiedCount.toString()}`)
	return { ok : true }
}

async function importCollectionsToVault(progressCallback = null, collectionKey = null) {
	return withVaultMutation(async () => {
		if ( serveIPC.isFoldersDirty ) {
			progressCallback?.({
				current : 0,
				label : 'Collection changes are pending; rescanning all tracked folders before the Vault scan.',
				stage : 'folderScan',
				total : 1,
				value : null,
			})
			await processModFoldersAndWait()
			progressCallback?.({
				current : 1,
				label : 'Tracked folders refreshed; preparing the Vault import.',
				stage : 'folderScan',
				total : 1,
				value : 100,
			})
		}
		return importCollectionsToVaultImpl(progressCallback, collectionKey)
	})
}

// eslint-disable-next-line complexity
async function importCollectionsToVaultImpl(progressCallback = null, collectionKey = null) {
	const importStartedAt = performance.now()
	const stats = {
		eligible : 0,
		progressCalls : 0,
	}
	const skipReasons = {
		folder      : 0,
		missingFile : 0,
		missingPath : 0,
		nonZip      : 0,
	}
	let scanned = 0
	let imported = 0
	let skipped = 0
	const errors = []
	const report = []

	let stepStartedAt = performance.now()
	const originalRecords = getStoredModLibraryRecords()
	const records = Object.fromEntries(Object.entries(originalRecords).map(([hash, record]) => [hash, { ...record }]))
	const collectionKeys = collectionKey === null ? [...serveIPC.modCollect.collections] : [collectionKey]
	if ( collectionKey !== null && !serveIPC.modCollect.collections.has(collectionKey) ) {
		throw new Error('Collection could not be found.')
	}
	const collectionMods = collectionKeys.map((collectKey) => ({
		collectKey,
		mods : serveIPC.modCollect.getModListFromCollection(collectKey),
	}))
	const collectionNames = new Map(collectionMods.map(({ collectKey }) => [
		collectKey,
		serveIPC.modCollect.mapCollectionToName(collectKey) ?? collectKey,
	]))
	const metadataContext = {
		cachedModHubMetadata : getModHubMetadataSnapshot(),
		collectionNames,
		sourceSites : serveIPC.storeSites.store,
	}
	const sourceHashCache = serveIPC.storeLibrary.get('sourceHashCache', {})
	const totalMods = collectionMods.reduce((sum, collection) => sum + collection.mods.length, 0)
	addPerformanceStat(stats, 'collectionBuildMS', performance.now() - stepStartedAt)

	const sendProgress = () => {
		if ( typeof progressCallback !== 'function' ) { return }
		const progressStartedAt = performance.now()
		progressCallback({
			current : scanned,
			label   : totalMods === 0 ? 'No collection mods found' : `${scanned} / ${totalMods}`,
			total   : totalMods,
			value   : totalMods === 0 ? 100 : (scanned / totalMods) * 100,
		})
		addPerformanceStat(stats, 'progressMS', performance.now() - progressStartedAt)
		incrementPerformanceStat(stats, 'progressCalls')
	}

	// Collection associations describe the current monitored set, not historical membership.
	// A full scan rebuilds every association; a focused scan only refreshes the selected collection.
	stepStartedAt = performance.now()
	const focusedCollectionName = collectionKey === null ? null : collectionNames.get(collectionKey) ?? collectionKey
	for ( const [hash, record] of Object.entries(records) ) {
		records[hash] = {
			...record,
			collections : focusedCollectionName === null
				? []
				: (record.collections ?? []).filter((collectionName) => collectionName !== focusedCollectionName),
		}
	}
	addPerformanceStat(stats, 'associationResetMS', performance.now() - stepStartedAt)
	sendProgress()

	for ( const { collectKey, mods } of collectionMods ) {
		for ( const modRecord of mods ) {
			scanned++
			try {
				stepStartedAt = performance.now()
				const modPath = modRecord?.fileDetail?.fullPath
				const skipReason = (() => {
					if ( typeof modPath !== 'string' || modPath === '' ) { return 'missingPath' }
					if ( modRecord.fileDetail.isFolder ) { return 'folder' }
					if ( !modPath.toLowerCase().endsWith('.zip') ) { return 'nonZip' }
					if ( !fs.existsSync(modPath) ) { return 'missingFile' }
					return null
				})()
				if ( skipReason !== null ) {
					addPerformanceStat(stats, 'eligibilityMS', performance.now() - stepStartedAt)
					skipReasons[skipReason]++
					incrementPerformanceStat(stats, `skip_${skipReason}`)
					addPerformanceSample(stats, `skip_${skipReason}_samples`, modPath ?? modRecord?.fileDetail?.shortName ?? 'unknown')
					skipped++
					const skipLabels = { folder : 'Folder, not a ZIP file', missingFile : 'File not found on disk', missingPath : 'No file path recorded', nonZip : 'Not a ZIP file' }
					report.push({ collection : collectionNames.get(collectKey) ?? collectKey, detail : skipLabels[skipReason], file : modRecord?.fileDetail?.shortName ?? modPath ?? 'Unknown file', outcome : 'Skipped' })
					continue
				}
				addPerformanceStat(stats, 'eligibilityMS', performance.now() - stepStartedAt)
				incrementPerformanceStat(stats, 'eligible')

				const collectionName = collectionNames.get(collectKey) ?? collectKey
				// eslint-disable-next-line no-await-in-loop
				const incrementalHandled = await tryIncrementalVaultCollectionImport(
					modRecord.fileDetail.fullPath,
					collectionName,
					records,
					sourceHashCache,
					stats
				)
				if ( incrementalHandled ) {
					imported++
					report.push({ collection : collectionName, detail : 'ZIP checked and processed by the Vault scan.', file : modRecord?.fileDetail?.shortName ?? modPath, outcome : 'Scanned into Vault' })
					continue
				}

				stepStartedAt = performance.now()
				// eslint-disable-next-line no-await-in-loop
				const [, includeDetail] = await serveIPC.modCollect.detailMod(modRecord.colUUID)
				addPerformanceStat(stats, 'detailLookupMS', performance.now() - stepStartedAt)

				stepStartedAt = performance.now()
				const metadata = collectionModVaultMetadata(modRecord, collectKey, {
					...metadataContext,
					includeDetail,
				})
				addPerformanceStat(stats, 'metadataMS', performance.now() - stepStartedAt)

				// Keep large ZIP hashing sequential to avoid excessive disk and memory pressure.
				// eslint-disable-next-line no-await-in-loop
				await registerModLibraryFile(modRecord.fileDetail.fullPath, metadata, stats, {
					deferInvalidate : true,
					deferStore      : true,
					originalRecords,
					records,
					sourceHashCache,
				})
				imported++
				report.push({ collection : collectionName, detail : 'ZIP checked and processed by the Vault scan.', file : modRecord?.fileDetail?.shortName ?? modPath, outcome : 'Scanned into Vault' })
			} catch (err) {
				const error = {
					error : err.message,
					file  : modRecord?.fileDetail?.shortName ?? modRecord?.fileDetail?.fullPath ?? 'unknown',
				}
				errors.push(error)
				report.push({ collection : collectionNames.get(collectKey) ?? collectKey, detail : error.error, file : error.file, outcome : 'Error' })
			} finally {
				sendProgress()
			}
		}
	}

	finalizeVaultRecordChangeStats(stats, records, originalRecords)

	if ( (stats.registerRecordChanges ?? 0) > 0 ) {
		stepStartedAt = performance.now()
		serveIPC.storeLibrary.set('records', records)
		addPerformanceStat(stats, 'finalStoreMS', performance.now() - stepStartedAt)
	} else {
		incrementPerformanceStat(stats, 'finalStoreSkips')
	}

	if ( (stats.registerHashCacheUpdates ?? 0) > 0 ) {
		stepStartedAt = performance.now()
		serveIPC.storeLibrary.set('sourceHashCache', sourceHashCache)
		addPerformanceStat(stats, 'finalHashCacheStoreMS', performance.now() - stepStartedAt)
	} else {
		incrementPerformanceStat(stats, 'finalHashCacheStoreSkips')
	}

	if ( (stats.registerRecordChanges ?? 0) > 0 ) {
		stepStartedAt = performance.now()
		invalidateModLibrarySummary()
		addPerformanceStat(stats, 'finalInvalidateMS', performance.now() - stepStartedAt)
	} else {
		incrementPerformanceStat(stats, 'finalInvalidateSkips')
	}

	stepStartedAt = performance.now()
	const summary = getModLibrarySummary()
	addPerformanceStat(stats, 'summaryMS', performance.now() - stepStartedAt)

	logPerformanceDuration('Vault collection import', importStartedAt, [
		`collections=${collectionMods.length.toString()}`,
		`mods=${totalMods.toString()}`,
		`eligible=${stats.eligible.toString()}`,
		`imported=${imported.toString()}`,
		`skipped=${skipped.toString()}`,
		`errors=${errors.length.toString()}`,
	].join(' '))
	serveIPC.log.info('performance', [
		'Vault collection import internals',
		`collectionBuild=${(stats.collectionBuildMS ?? 0).toFixed(1)} ms`,
		`associationReset=${(stats.associationResetMS ?? 0).toFixed(1)} ms`,
		`eligibility=${(stats.eligibilityMS ?? 0).toFixed(1)} ms`,
		`detailLookup=${(stats.detailLookupMS ?? 0).toFixed(1)} ms`,
		`metadata=${(stats.metadataMS ?? 0).toFixed(1)} ms`,
		`incremental=${(stats.incrementalTotalMS ?? 0).toFixed(1)} ms`,
		`incrementalStat=${(stats.incrementalStatMS ?? 0).toFixed(1)} ms`,
		`registerTotal=${(stats.registerTotalMS ?? 0).toFixed(1)} ms`,
		`registerHash=${(stats.registerHashMS ?? 0).toFixed(1)} ms`,
		`registerHashLookup=${(stats.registerHashLookupMS ?? 0).toFixed(1)} ms`,
		`registerCopy=${(stats.registerCopyMS ?? 0).toFixed(1)} ms`,
		`registerStore=${(stats.registerStoreMS ?? 0).toFixed(1)} ms`,
		`registerInvalidate=${(stats.registerInvalidateMS ?? 0).toFixed(1)} ms`,
		`finalStore=${(stats.finalStoreMS ?? 0).toFixed(1)} ms`,
		`finalHashCacheStore=${(stats.finalHashCacheStoreMS ?? 0).toFixed(1)} ms`,
		`finalInvalidate=${(stats.finalInvalidateMS ?? 0).toFixed(1)} ms`,
		`summary=${(stats.summaryMS ?? 0).toFixed(1)} ms`,
		`progress=${(stats.progressMS ?? 0).toFixed(1)} ms`,
		`progressCalls=${(stats.progressCalls ?? 0).toString()}`,
		`registerCalls=${(stats.registerCalls ?? 0).toString()}`,
		`recordChanges=${(stats.registerRecordChanges ?? 0).toString()}`,
		`recordSkips=${(stats.registerRecordSkips ?? 0).toString()}`,
		`storeDefers=${(stats.registerStoreDefers ?? 0).toString()}`,
		`invalidateDefers=${(stats.registerInvalidateDefers ?? 0).toString()}`,
		`finalStoreSkips=${(stats.finalStoreSkips ?? 0).toString()}`,
		`finalInvalidateSkips=${(stats.finalInvalidateSkips ?? 0).toString()}`,
		`finalHashCacheStoreSkips=${(stats.finalHashCacheStoreSkips ?? 0).toString()}`,
		`incrementalHits=${(stats.incrementalHits ?? 0).toString()}`,
		`incrementalMisses=${(stats.incrementalMisses ?? 0).toString()}`,
		`incrementalFallbackMissingRecord=${(stats.incrementalFallbackMissingRecord ?? 0).toString()}`,
		`incrementalFallbackMissingVaultFile=${(stats.incrementalFallbackMissingVaultFile ?? 0).toString()}`,
		`hashCacheHits=${(stats.registerHashCacheHits ?? 0).toString()}`,
		`hashCacheMisses=${(stats.registerHashCacheMisses ?? 0).toString()}`,
		`hashCacheUpdates=${(stats.registerHashCacheUpdates ?? 0).toString()}`,
		`copies=${(stats.registerCopies ?? 0).toString()}`,
		`copySkips=${(stats.registerCopySkips ?? 0).toString()}`,
		`changedFields=${Object.entries(stats.changedRecordFields ?? {}).sort((first, second) => second[1] - first[1]).slice(0, 8).map(([field, count]) => `${field}:${count}`).join(',') || 'none'}`,
		`changedSamples=${(stats.changedRecordSamples ?? []).join(',') || 'none'}`,
		`skipReasons=missingPath:${skipReasons.missingPath},folder:${skipReasons.folder},nonZip:${skipReasons.nonZip},missingFile:${skipReasons.missingFile}`,
		`skipMissingPathSamples=${(stats.skip_missingPath_samples ?? []).join('|') || 'none'}`,
		`skipFolderSamples=${(stats.skip_folder_samples ?? []).join('|') || 'none'}`,
		`skipNonZipSamples=${(stats.skip_nonZip_samples ?? []).join('|') || 'none'}`,
		`skipMissingFileSamples=${(stats.skip_missingFile_samples ?? []).join('|') || 'none'}`,
	].join(' '))

	return {
		errors,
		imported,
		ok : errors.length === 0,
		report,
		scanned,
		skipped,
		skipReasons,
		summary,
	}
}

async function importSingleModToVault(modID) {
	return withVaultMutation(() => importSingleModToVaultImpl(modID))
}

async function importSingleModToVaultImpl(modID) {
	const modRecord = serveIPC.modCollect.modColUUIDToRecord(modID)
	const collectKey = modID.split('--')[0]
	const collectionName = serveIPC.modCollect.mapCollectionToName(collectKey) ?? collectKey
	const modPath = modRecord?.fileDetail?.fullPath
	if ( typeof modPath !== 'string' || modPath === '' ) { throw new Error('This mod does not have a file path.') }
	if ( modRecord.fileDetail.isFolder ) { throw new Error('Only ZIP mods can be scanned into the Vault.') }
	if ( !modPath.toLowerCase().endsWith('.zip') ) { throw new Error('Only ZIP mods can be scanned into the Vault.') }
	if ( !fs.existsSync(modPath) ) { throw new Error('The mod ZIP could not be found on disk.') }

	const [, includeDetail] = await serveIPC.modCollect.detailMod(modRecord.colUUID)
	const metadata = collectionModVaultMetadata(modRecord, collectKey, {
		cachedModHubMetadata : getModHubMetadataSnapshot(),
		collectionNames : new Map([[collectKey, collectionName]]),
		includeDetail,
		sourceSites : serveIPC.storeSites.store,
	})
	const libraryRecord = await registerModLibraryFile(modPath, metadata)
	return {
		collectionName,
		fileName : libraryRecord.fileName,
		modName  : metadata.modName || modRecord.fileDetail.shortName,
		ok       : true,
	}
}

async function refreshVaultModHubMetadata(progressCallback = null, shouldCancel = () => false) {
	return withVaultMutation(() => refreshVaultModHubMetadataImpl(progressCallback, shouldCancel))
}

// eslint-disable-next-line complexity
async function refreshVaultModHubMetadataImpl(progressCallback = null, shouldCancel = () => false) {
	const records = getStoredModLibraryRecords()
	for ( const [hash, record] of Object.entries(records) ) {
		const modHubState = modHubStateForLibraryRecord(record)
		if ( modHubState.id === null ) { continue }
		records[hash] = {
			...record,
			modHubIDs : uniqueCleanArray([...(record.modHubIDs ?? []), modHubState.id.toString()]),
		}
	}
	const modHubIDs = uniqueCleanArray(Object.values(records).flatMap((record) => record.modHubIDs ?? []))
	let refreshed = 0
	let checked = 0
	const errors = []
	const sendProgress = () => {
		if ( typeof progressCallback !== 'function' ) { return }
		progressCallback({
			current : checked,
			label   : modHubIDs.length === 0 ? 'No ModHub-linked mods found' : `${checked} / ${modHubIDs.length}`,
			total   : modHubIDs.length,
			value   : modHubIDs.length === 0 ? 100 : (checked / modHubIDs.length) * 100,
		})
	}
	sendProgress()

	for ( const modHubID of modHubIDs ) {
		if ( shouldCancel() ) { break }
		// Read ModHub pages sequentially to avoid hammering the service.
		// eslint-disable-next-line no-await-in-loop
		const metadata = await fetchModHubMetadata(modHubID, { force : true })
		checked++
		if ( metadata?.ok ) {
			refreshed++
		} else {
			errors.push({
				id    : modHubID,
				error : metadata?.error ?? 'Category not found',
			})
		}
		sendProgress()
	}
	const cancelled = shouldCancel() && checked < modHubIDs.length
	if ( cancelled && checked < modHubIDs.length && typeof progressCallback === 'function' ) {
		progressCallback({ current : checked, label : 'Cancellation requested; saving results already received', total : modHubIDs.length, value : (checked / Math.max(modHubIDs.length, 1)) * 100 })
	}

	for ( const [hash, record] of Object.entries(records) ) {
		const categories = []
		const categoryPaths = []
		const authors = [...(record.authors ?? [])]
		const releasedDates = [...(record.modHubReleasedDates ?? [])]
		const screenshots = [...(record.modHubScreenshots ?? [])]
		const versions = [...(record.modHubVersions ?? [])]
		for ( const modHubID of record.modHubIDs ?? [] ) {
			const metadata = getCachedModHubMetadata(modHubID)
			if ( typeof metadata?.category === 'string' && metadata.category !== '' ) {
				categories.push(metadata.category)
				categoryPaths.push((metadata.categoryPath ?? [metadata.category]).join(' > '))
			}
			if ( typeof metadata?.author === 'string' && metadata.author !== '' ) { authors.push(metadata.author) }
			if ( typeof metadata?.released === 'string' && metadata.released !== '' ) { releasedDates.push(metadata.released) }
			screenshots.push(...(metadata?.screenshots ?? []))
			if ( typeof metadata?.version === 'string' && metadata.version !== '' ) { versions.push(metadata.version) }
			const catalogueVersion = serveIPC.modCollect.modHubVersionModHubId(modHubID)
			if ( !modHubPageUnavailable(metadata) && typeof catalogueVersion === 'string' && catalogueVersion !== '' ) { versions.push(catalogueVersion) }
		}
		records[hash] = {
			...record,
			modHubCategories    : uniqueCleanArray(categories),
			modHubCategoryPaths : uniqueCleanArray(categoryPaths),
			modHubReleasedDates : uniqueCleanArray(releasedDates),
			modHubScreenshots   : mergeModHubScreenshots([screenshots]),
			modHubVersions      : uniqueCleanArray(versions),
			authors             : uniqueCleanArray(authors),
			updatedAt           : new Date().toISOString(),
		}
	}
	serveIPC.storeLibrary.set('records', records)
	invalidateModLibrarySummary()

	return {
		cancelled,
		errors,
		ok : errors.length === 0,
		refreshed,
		scanned : checked,
		summary : getModLibrarySummary(),
		total : modHubIDs.length,
	}
}

async function backupModToLibrary(filePath, metadata = {}, options = {}) {
	if ( !fs.existsSync(filePath) ) {
		return {
			backupHash : null,
			backupPath : null,
			didBackup  : false,
		}
	}

	const libraryRecord = await registerModLibraryFile(filePath, {
		collectionName : metadata.collectionName,
		fileName       : metadata.fileName ?? path.basename(filePath),
		author         : metadata.author,
		modName        : metadata.modName,
		source         : metadata.source ?? 'Collection',
		sourceURL      : metadata.sourceURL ?? null,
		version        : metadata.version,
	}, null, options)

	return {
		backupHash : libraryRecord.hash,
		backupPath : libraryRecord.libraryPath,
		didBackup  : true,
	}
}

async function downloadGitHubZipToPath(download, filePath) {
	return measureModUpdatePhase('downloadMS', () => downloadModZipToPath(download, filePath))
}

async function downloadModZipToPath(download, filePath) {
	if ( typeof download?.url !== 'string' || typeof download?.fileName !== 'string' ) {
		throw new Error('Invalid download candidate')
	}

	const url = new URL(download.url)
	if ( url.protocol !== 'https:' ) { throw new Error('Only HTTPS downloads are allowed') }
	if ( !download.fileName.toLowerCase().endsWith('.zip') ) { throw new Error('Only ZIP downloads are allowed') }

	await fsPromise.mkdir(path.dirname(filePath), { recursive : true })
	const tempPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${Date.now()}.download`)

	try {
		await new Promise((resolve, reject) => {
			const request = net.request(download.url)
			if ( /^cdn\d+\.giants-software\.com$/iu.test(url.hostname) ) {
				request.setHeader('Accept', 'application/zip, application/octet-stream;q=0.9, */*;q=0.8')
				request.setHeader('Referer', 'https://www.farming-simulator.com/')
				request.setHeader('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) FSG-Mod-Assistant')
			}
			request.on('response', (response) => {
				if ( response.statusCode < 200 || response.statusCode >= 400 ) {
					reject(new Error(`Download failed with status ${response.statusCode}`))
					return
				}

				const writeStream = fs.createWriteStream(tempPath)
				response.pipe(writeStream)
				response.on('error', reject)
				writeStream.on('error', reject)
				writeStream.on('finish', () => {
					writeStream.close(resolve)
				})
			})
			request.on('error', reject)
			request.end()
		})

		await fsPromise.rm(filePath, { force : true })
		await fsPromise.rename(tempPath, filePath)
		return filePath
	} catch (err) {
		await fsPromise.rm(tempPath, { force : true }).catch(() => {})
		throw err
	}
}

function validateModZipIntegrity(filePath, options = {}) {
	const startedAt = performance.now()
	try { return validateModZipContents(filePath, options) } finally {
		addPerformanceStat(modUpdateDiagnostics.getStore(), 'validationMS', performance.now() - startedAt)
		incrementPerformanceStat(modUpdateDiagnostics.getStore(), 'validationCalls')
	}
}

// eslint-disable-next-line complexity
function validateModZipContents(filePath, { expectedVersion = null, label = 'Mod ZIP', includeParsed = false } = {}) {
	if ( typeof filePath !== 'string' || !fs.existsSync(filePath) ) {
		throw new Error(`${label} could not be found.`)
	}

	const fileStats = fs.statSync(filePath)
	if ( !fileStats.isFile() || fileStats.size === 0 ) {
		throw new Error(`${label} is empty or is not a file.`)
	}

	let parsedMod
	try {
		parsedMod = JSON.parse(parseModLastPass(filePath))
	} catch {
		throw new Error(`${label} is not a readable Farming Simulator mod ZIP.`)
	}

	const downloadedVersion = parsedMod?.modDesc?.version
	if ( typeof downloadedVersion !== 'string' || downloadedVersion === '' ) {
		throw new Error(`${label} does not contain a readable mod version.`)
	}
	if ( typeof expectedVersion === 'string' && expectedVersion !== '' && compareModVersions(downloadedVersion, expectedVersion) !== 0 ) {
		throw new Error(`${label} contains version ${downloadedVersion}, but version ${expectedVersion} was expected.`)
	}

	return {
		fileName : path.basename(filePath),
		author   : parsedMod?.modDesc?.author ?? null,
		modName  : parsedMod?.fileDetail?.shortName ?? path.basename(filePath, path.extname(filePath)),
		ok       : true,
		size     : fileStats.size,
		version  : downloadedVersion,
		...(includeParsed ? { parsedMod } : {}),
	}
}

function getCollectionModRecord(collectionKey, modName) {
	const collection = serveIPC.modCollect.allModList?.[collectionKey]
	if ( typeof collection?.mods !== 'object' ) { return null }
	return Object.values(collection.mods).find((mod) => mod?.fileDetail?.shortName === modName) ?? null
}

async function downloadUpdateToVault(download, options = {}) {
	return withVaultMutation(() => measureModUpdate('vault', download, () => storeDownloadedVaultUpdate(download, options)))
}

function savedItchUpdateProject(download) {
	const project = itchProjectURL(download.sourceURL)
	if ( project === null || project !== itchProjectURL(serveIPC.storeSites.get(download.modName, '')) ) {
		throw new Error('The saved itch.io source changed. Refresh update checks before installing.')
	}
	return project
}

function vaultItchUpdateProject(download) {
	const project = itchProjectURL(download.sourceURL)
	const modName = normalizeVaultModName(download.modName)
	const records = getStoredModLibraryRecords()
	const record = typeof download.vaultHash === 'string' ? records[download.vaultHash] : null
	const names = vaultRecordUpdateNames(record)
	const savedURL = names.map((name) => serveIPC.storeSites.get(name, '')).find((url) => url !== '')
	if ( project === null || !names.includes(modName) || project !== itchProjectURL(savedURL ?? record?.sourceURL) ) {
		throw new Error('The saved itch.io source changed. Refresh Vault update checks before downloading.')
	}
	const modKey = modName.toLowerCase()
	const alreadyStored = Object.values(records).some((entry) =>
		vaultRecordUpdateNames(entry).some((name) => name.toLowerCase() === modKey) &&
		safeModArray(entry.versions).some((version) => compareModVersions(version, download.version) >= 0) &&
		typeof entry.filePath === 'string' && fs.existsSync(entry.filePath))
	if ( alreadyStored ) { throw new Error('The Vault already has this version or a newer one. Refresh Vault update checks.') }
	return project
}

function vaultRecordUpdateNames(record) {
	return normalizedVaultModNames([...(record?.modNames ?? []), record?.fileName])
}

// eslint-disable-next-line complexity
async function storeDownloadedVaultUpdate(download, options = {}) {
	const fromItch = download?.sourceType === 'itch'
	if (
		typeof download?.fileName !== 'string' ||
		typeof download?.modName !== 'string' ||
		(fromItch ? typeof download?.version !== 'string' : typeof download?.url !== 'string')
	) {
		throw new Error('Invalid Vault update candidate')
	}

	const sourceName = updateSourceTypeLabel(download.sourceType)
	const assetName = safeDownloadFileName(download.fileName)
	const requestedModName = normalizeVaultModName(download.modName)
	const tempFolder = path.join(app.getPath('temp'), 'fsg-mod-assistant-vault-updates')
	const tempPath = path.join(tempFolder, `${crypto.randomUUID()}-${assetName}`)
	const registerOptions = {
		deferInvalidate : options.deferInvalidate === true,
		deferStore      : options.deferStore === true,
		records         : typeof options.records === 'object' && options.records !== null ? options.records : undefined,
	}
	let cachedLibrary = fromItch ? null : findCachedModLibraryFile({
		modName : requestedModName || download.modName,
		sourceURL : download.sourceURL ?? null,
		version : download.version,
	}, registerOptions.records ?? null)

	try {
		if ( cachedLibrary !== null ) {
			try {
				const integrity = validateModZipIntegrity(cachedLibrary.filePath, {
					expectedVersion : download.version,
					label           : `${sourceName} Vault cache`,
				})
				const record = await registerModLibraryFile(cachedLibrary.filePath, {
					fileName       : cachedLibrary.fileName ?? assetName,
					author         : integrity.author,
					gameVersion    : download.gameVersion ?? null,
					modHubID       : download.modHubID ?? null,
					modHubReleased : download.modHubReleased ?? null,
					modHubScreenshots : download.modHubScreenshots ?? [],
					modHubVersion  : download.sourceType === 'modhub' ? download.version : null,
					modName        : requestedModName || normalizeVaultModName(integrity.modName) || download.modName,
					source         : sourceName,
					sourceURL      : download.sourceURL ?? download.url,
					version        : integrity.version ?? download.version,
				}, null, registerOptions)
				return {
					fileName : record.fileName ?? cachedLibrary.fileName ?? assetName,
					hash     : record.hash ?? cachedLibrary.hash,
					modName  : requestedModName || normalizeVaultModName(integrity.modName) || download.modName,
					ok       : true,
					reused   : true,
					version  : integrity.version ?? download.version,
				}
			} catch {
				cachedLibrary = null
			}
		}

		await fsPromise.mkdir(tempFolder, { recursive : true })
		if ( fromItch ) {
			const project = options.vaultOnly === true ? vaultItchUpdateProject(download) : savedItchUpdateProject(download)
			const result = await measureModUpdatePhase('downloadMS', () => checkItchUpdate(project, download.modName, fetchWithTimeout, {
				expectedVersion : download.version,
				filePath        : tempPath,
			}))
			if ( !result.ok ) { throw new Error(result.error) }
		} else {
			await downloadGitHubZipToPath({ fileName : assetName, url : download.url }, tempPath)
		}
		const integrity = validateModZipIntegrity(tempPath, {
			expectedVersion : download.version,
			label           : `${sourceName} Vault download`,
		})
		const canonicalModName = requestedModName ||
			normalizeVaultModName(integrity.modName) ||
			normalizeVaultModName(assetName)
		const canonicalFileName = canonicalModName === ''
			? assetName
			: safeDownloadFileName(`${canonicalModName}.zip`)
		const record = await registerModLibraryFile(tempPath, {
			fileName       : canonicalFileName,
			author         : integrity.author,
			gameVersion    : download.gameVersion ?? null,
			modHubID       : download.modHubID ?? null,
			modHubReleased : download.modHubReleased ?? null,
			modHubScreenshots : download.modHubScreenshots ?? [],
			modHubVersion  : download.sourceType === 'modhub' ? download.version : null,
			modName        : canonicalModName || download.modName,
			source         : sourceName,
			sourceURL      : download.sourceURL ?? download.url,
			version        : integrity.version ?? download.version,
		}, null, registerOptions)
		return {
			fileName : record.fileName ?? canonicalFileName,
			hash     : record.hash,
			modName  : canonicalModName || requestedModName || download.modName,
			ok       : true,
			reused   : false,
			version  : integrity.version ?? download.version,
		}
	} finally {
		await fsPromise.rm(tempPath, { force : true }).catch(() => {})
	}
}

async function downloadToVaultAndApplyUpdate(download, onStage) {
	return withVaultMutation(() => measureModUpdate('collection-vault-first', download, () => applyVaultFirstCollectionUpdate(download, onStage)))
}

async function replaceCollectionZIP(sourcePath, targetPath, beforeReplace = null) {
	const stagedPath = path.join(path.dirname(targetPath), `.fsgma-${crypto.randomUUID()}.download`)
	try {
		await fsPromise.copyFile(sourcePath, stagedPath, fs.constants.COPYFILE_EXCL)
		if ( beforeReplace !== null ) { await beforeReplace(stagedPath) }
		await fsPromise.rename(stagedPath, targetPath)
	} finally {
		await fsPromise.rm(stagedPath, { force : true }).catch(() => {})
	}
}

function assertItchCollectionTarget(download, targetPath) {
	savedItchUpdateProject(download)
	const folder = serveIPC.modCollect.mapCollectionToFolder(download.collectionKey)
	if ( typeof folder !== 'string' || path.resolve(folder) !== path.dirname(targetPath) || !serveIPC.modFolders.has(folder) ||
		serveIPC.storeNote.get(`${download.collectionKey}.notes_frozen`, false) ) {
		throw new Error('The destination collection changed or is frozen. Refresh update checks before installing.')
	}
	if ( !fs.lstatSync(targetPath).isFile() ) {
		throw new Error('The local ZIP must be a regular file. Refresh update checks before installing.')
	}
}

// eslint-disable-next-line complexity
async function applyVaultFirstCollectionUpdate(download, onStage = () => {}) {
	const fromItch = download?.sourceType === 'itch'
	if (
		typeof download?.collectionKey !== 'string' ||
		typeof download?.fileName !== 'string' ||
		typeof download?.modName !== 'string' ||
		(fromItch ? typeof download?.version !== 'string' : typeof download?.url !== 'string')
	) {
		throw new Error('Invalid update candidate')
	}

	const modRecord = getCollectionModRecord(download.collectionKey, download.modName)
	if ( modRecord === null ) { throw new Error(`Mod not found in collection: ${download.modName}`) }
	if ( modRecord.fileDetail.isFolder ) { throw new Error(`Folder mods cannot be replaced yet: ${download.modName}`) }

	const collectionName = serveIPC.modCollect.mapCollectionToName(download.collectionKey) ?? download.collectionName ?? download.collectionKey
	const targetPath = path.join(serveIPC.modCollect.mapCollectionToFolder(download.collectionKey), path.basename(modRecord.fileDetail.fullPath))
	if ( fromItch && (modRecord.fileDetail.isDisabled || path.resolve(modRecord.fileDetail.fullPath) !== path.resolve(targetPath) ||
		path.basename(targetPath).toLowerCase() !== `${download.modName.toLowerCase()}.zip`) ) {
		throw new Error('The local mod must be an enabled ZIP with the matching filename.')
	}
	let originalHash
	let previousVersion = modRecord.modDesc.version
	if ( fromItch ) {
		assertItchCollectionTarget(download, targetPath)
		originalHash = await sha256File(targetPath)
		previousVersion = validateModZipIntegrity(targetPath, { label : 'Current collection ZIP' }).version
		const comparison = compareModVersions(previousVersion, download.version)
		if ( !Number.isFinite(comparison) || comparison >= 0 ) {
			throw new Error('The selected itch.io version is no longer newer than the local ZIP. Refresh update checks.')
		}
	}
	const deferredRecords = fromItch ? null : getStoredModLibraryRecords()
	const registerOptions = deferredRecords === null ? {} : {
		deferInvalidate : true,
		deferStore      : true,
		records         : deferredRecords,
	}
	onStage('vault')
	const vaultResult = await measureModUpdatePhase('vaultStoreMS', () => downloadUpdateToVault(download, registerOptions))
	if ( typeof vaultResult?.hash !== 'string' || vaultResult.hash === '' ) {
		throw new Error('The update was not stored in the Vault.')
	}

	const vaultRecord = (deferredRecords ?? getStoredModLibraryRecords())[vaultResult.hash]
	if ( typeof vaultRecord === 'undefined' ) { throw new Error('Stored Vault update record could not be found.') }
	if ( typeof vaultRecord.filePath !== 'string' || !fs.existsSync(vaultRecord.filePath) ) { throw new Error('Stored Vault update ZIP could not be found on disk.') }

	const sourceIntegrity = validateModZipIntegrity(vaultRecord.filePath, {
		expectedVersion : download.version,
		label           : 'Vault update ZIP',
	})
	onStage('backup')
	const backupResult = await measureModUpdatePhase('backupMS', () => backupModToLibrary(targetPath, {
		collectionName,
		fileName  : path.basename(targetPath),
		author    : modRecord.modDesc.author,
		modName   : download.modName,
		source    : 'Collection',
		sourceURL : download.sourceURL ?? null,
		version   : previousVersion,
	}, registerOptions))
	if ( fromItch ) {
		if ( !backupResult.didBackup ) { throw new Error('The local ZIP could not be backed up. The update was not applied.') }
		if ( backupResult.backupHash !== originalHash ) { throw new Error('The local ZIP changed during the update. Refresh update checks before installing.') }
		validateModZipIntegrity(backupResult.backupPath, {
			expectedVersion : previousVersion,
			label           : 'Vault rollback backup ZIP',
		})
	}
	onStage('install')
	await measureModUpdatePhase('installCopyMS', () => fromItch ?
		replaceCollectionZIP(vaultRecord.filePath, targetPath, async () => {
			assertItchCollectionTarget(download, targetPath)
			if ( await sha256File(targetPath) !== originalHash ) {
				throw new Error('The local ZIP changed during the update. Refresh update checks before installing.')
			}
			assertItchCollectionTarget(download, targetPath)
		}) :
		fsPromise.copyFile(vaultRecord.filePath, targetPath))
	const targetIntegrity = fromItch ? sourceIntegrity : validateModZipIntegrity(targetPath, {
		expectedVersion : sourceIntegrity.version,
		label           : 'Updated collection ZIP',
	})

	const records = deferredRecords ?? getStoredModLibraryRecords()
	const installedRecord = records[vaultResult.hash] ?? vaultRecord
	records[vaultResult.hash] = {
		...installedRecord,
		collections : uniqueCleanArray([...(installedRecord.collections ?? []), collectionName]),
		updatedAt   : new Date().toISOString(),
	}
	try {
		await measureModUpdatePhase('finalRecordStoreMS', () => serveIPC.storeLibrary.set('records', records))
	} catch (err) {
		if ( !fromItch ) { throw err }
		// The ZIP and its rollback backup were already recorded before replacing the local file.
		serveIPC.log.warning('update', 'Could not associate the installed Vault ZIP with its collection', err.message)
	}
	await measureModUpdatePhase('finalInvalidateMS', () => invalidateModLibrarySummary({ deferDiskCleanup : true }))

	return {
		backupHash : backupResult.backupHash,
		backupPath : backupResult.backupPath,
		collectionName,
		currentHash : vaultResult.hash,
		currentLibraryPath : vaultRecord.filePath,
		fileName : path.basename(targetPath),
		integrityVersion : targetIntegrity.version,
		previousVersion,
		replacedExisting : true,
		sourceLabel : updateSourceTypeLabel(download.sourceType),
		targetPath,
		vaultFileName : vaultRecord.fileName ?? vaultResult.fileName ?? download.fileName,
		vaultReused : vaultResult.reused === true,
	}
}

// eslint-disable-next-line complexity
async function installManifestMod(collectionKey, download) {
	if ( typeof collectionKey !== 'string' || typeof download?.modName !== 'string' || typeof download?.remoteVersion !== 'string' ) {
		throw new Error('Invalid shared-collection download.')
	}
	const collection = (await getVaultCollections()).find((entry) => entry.key === collectionKey)
	if ( typeof collection === 'undefined' ) { throw new Error('The destination collection is no longer available.') }

	const existingMod = getCollectionModRecord(collectionKey, download.modName)
	if ( existingMod !== null && compareModVersions(existingMod.modDesc.version, download.remoteVersion) >= 0 ) {
		return { modName : download.modName, skipped : true, version : existingMod.modDesc.version }
	}

	const sourceName = updateSourceTypeLabel(download.sourceType)
	const assetName = safeDownloadFileName(download.assetName ?? `${download.modName}.zip`)
	const tempFolder = path.join(app.getPath('temp'), 'fsg-mod-assistant-manifest-downloads', safeDownloadFolderName(collection.name))
	const tempPath = path.join(tempFolder, `${Date.now()}-${assetName}`)
	let cachedLibrary = findCachedModLibraryFile({
		modName   : download.modName,
		sourceURL : download.sourceURL ?? null,
		version   : download.remoteVersion,
	})

	try {
		if ( cachedLibrary !== null ) {
			try {
				validateModZipIntegrity(cachedLibrary.filePath, { expectedVersion : download.remoteVersion, label : 'Cached shared-collection ZIP' })
			} catch {
				cachedLibrary = null
			}
		}

		let libraryRecord = cachedLibrary
		if ( libraryRecord === null ) {
			if ( typeof download.downloadURL !== 'string' || download.downloadURL === '' ) {
				throw new Error(`${download.modName} requires a manual download.`)
			}
			await downloadGitHubZipToPath({ fileName : assetName, url : download.downloadURL }, tempPath)
			const integrity = validateModZipIntegrity(tempPath, { expectedVersion : download.remoteVersion, label : `${sourceName} shared-collection ZIP` })
			libraryRecord = await registerModLibraryFile(tempPath, {
				collectionName : collection.name,
				fileName       : assetName,
				author         : integrity.author,
				modHubID       : download.modHubID ?? null,
				modHubScreenshots : download.modHubScreenshots ?? [],
				modHubVersion  : download.sourceType === 'modhub' ? download.remoteVersion : null,
				modName        : integrity.modName,
				source         : sourceName,
				sourceURL      : download.sourceURL ?? null,
				version        : integrity.version,
			})
		}

		const sourcePath = libraryRecord.libraryPath ?? libraryRecord.filePath
		const sourceIntegrity = validateModZipIntegrity(sourcePath, { expectedVersion : download.remoteVersion, label : 'Shared-collection Vault ZIP' })
		const targetPath = path.join(collection.path, assetName)
		const previousPath = existingMod?.fileDetail?.fullPath ?? (fs.existsSync(targetPath) ? targetPath : null)
		let backupResult = { backupHash : null, backupPath : null }
		let previousVersion = null

		if ( previousPath !== null && fs.existsSync(previousPath) ) {
			const previousIntegrity = validateModZipIntegrity(previousPath, { label : 'Existing collection ZIP' })
			previousVersion = previousIntegrity.version
			backupResult = await backupModToLibrary(previousPath, {
				collectionName : collection.name,
				fileName       : path.basename(previousPath),
				modName        : download.modName,
				source         : 'Collection',
				sourceURL      : download.sourceURL ?? null,
				version        : previousVersion,
			})
		}

		await fsPromise.mkdir(collection.path, { recursive : true })
		await fsPromise.copyFile(sourcePath, targetPath)
		if ( previousPath !== null && path.resolve(previousPath) !== path.resolve(targetPath) ) {
			await fsPromise.rm(previousPath, { force : true })
		}
		const targetIntegrity = validateModZipIntegrity(targetPath, { expectedVersion : sourceIntegrity.version, label : 'Imported collection ZIP' })

		addCollectionHistoryEntry({
			action             : 'manifest_installed',
			backupHash         : backupResult.backupHash,
			backupPath         : backupResult.backupPath,
			collectionName     : collection.name,
			currentHash        : libraryRecord.hash,
			currentLibraryPath : sourcePath,
			currentVersion     : targetIntegrity.version,
			fileName           : assetName,
			integrityChecked   : true,
			integrityVersion   : targetIntegrity.version,
			modName            : targetIntegrity.modName,
			previousVersion,
			replacedExisting   : previousPath !== null,
			source             : cachedLibrary === null ? sourceName : `${sourceName} cache`,
			sourceURL          : download.sourceURL ?? null,
			targetPath,
		})

		return { modName : targetIntegrity.modName, ok : true, skipped : false, version : targetIntegrity.version }
	} finally {
		await fsPromise.rm(tempPath, { force : true }).catch(() => {})
	}
}

async function installCollectionManifestMods(collectionKey, downloads) {
	if ( !Array.isArray(downloads) || downloads.length === 0 ) { throw new Error('No downloadable manifest mods were selected.') }
	const results = []
	for ( const download of downloads ) {
		// Install sequentially so two renamed mods cannot overwrite the same destination at once.
		try {
			// eslint-disable-next-line no-await-in-loop
			results.push(await installManifestMod(collectionKey, download))
		} catch (err) {
			results.push({ error : err.message, modName : download?.modName ?? 'Unknown mod', ok : false, skipped : false })
		}
	}
	funcLib.general.toggleFolderDirty()
	await processModFoldersAndWait()
	return {
		failed    : results.filter((result) => result.ok === false).length,
		installed : results.filter((result) => result.ok !== false && !result.skipped).length,
		ok        : true,
		results,
		skipped   : results.filter((result) => result.ok !== false && result.skipped).length,
	}
}

function hasRollbackBackup(update) {
	return getLatestRollbackEntry(update) !== null
}

function getLatestRollbackEntry(update) {
	return getRollbackEntries(update)[0] ?? null
}

function collectionBackupIndex() {
	const backups = new Map()
	for ( const entry of serveIPC.storeHistory.get('entries', []) ) {
		if ( entry?.action !== 'update_applied' && entry?.action !== 'update_rolled_back' ) { continue }
		if ( typeof entry.backupPath !== 'string' || typeof entry.targetPath !== 'string' ) { continue }
		const key = sourceHashCacheKey(entry.targetPath)
		if ( !backups.has(key) ) { backups.set(key, []) }
		backups.get(key).push(entry)
	}
	return backups
}

function installedModZIP(mod) {
	const filePath = mod?.fileDetail?.fullPath
	if ( typeof filePath !== 'string' || mod.fileDetail.isFolder || path.extname(filePath).toLowerCase() !== '.zip' ) { return null }
	return filePath
}

function olderCollectionBackups(mod, backups) {
	const filePath = installedModZIP(mod)
	if ( filePath === null ) { return [] }
	const version = mod.modDesc?.version
	const seenVersions = new Set()
	return (backups.get(sourceHashCacheKey(filePath)) ?? []).filter((entry) => {
		const backupVersion = entry.previousVersion
		if ( compareModVersions(version, backupVersion) !== 1 || !fs.existsSync(entry.backupPath) ) { return false }
		const key = versionParts(backupVersion).join('.')
		if ( seenVersions.has(key) ) { return false }
		seenVersions.add(key)
		return true
	})
}

function getRollbackEntries(update) {
	if ( typeof update?.collectionKey !== 'string' || typeof update?.modName !== 'string' ) { return [] }
	const mod = getCollectionModRecord(update.collectionKey, update.modName)
	return olderCollectionBackups(mod, collectionBackupIndex())
}

let vaultVersionIndex = null

function getVaultVersionIndex() {
	if ( vaultVersionIndex?.revision === modLibraryIndexRevision ) { return vaultVersionIndex.pending }
	const revision = modLibraryIndexRevision
	const pending = new Promise((resolve, reject) => {
		const worker = new Worker(path.join(__dirname, 'lib', 'vaultStartupWorker.js'), {
			workerData : { filePath : path.join(app.getPath('userData'), 'mod_library.json'), versionsOnly : true },
		})
		worker.once('message', (records) => {
			const index = new Map()
			for ( const record of records ) {
				const key = record.fileName.toLowerCase()
				if ( !index.has(key) ) { index.set(key, []) }
				index.get(key).push({ ...record, version : newestKnownVersion(record.versions) })
			}
			resolve(revision === modLibraryIndexRevision ? index : getVaultVersionIndex())
		})
		worker.once('error', reject)
		worker.once('exit', (code) => { reject(new Error(`Vault version reader exited without returning data (code ${code})`)) })
	}).catch((err) => {
		if ( vaultVersionIndex?.revision === revision ) { vaultVersionIndex = null }
		serveIPC.log.warning('mod-vault', 'Could not load Vault versions', err.message)
		return new Map()
	})
	vaultVersionIndex = { pending, revision }
	return pending
}

let discoveryStore = null
let discoveryRefresh = null
const discoveryDownloads = new Map()

function refreshItchDiscovery(store) {
	discoveryRefresh ??= fetchItchDiscoveryFeed(fetchWithTimeout).then((incoming) => {
		const previous = store.get('feed', {}).entries ?? []
		const feed = { entries : mergeItchDiscoveryListings(previous, incoming), refreshedAt : Date.now() }
		store.set('feed', feed)
		return feed
	}).finally(() => { discoveryRefresh = null })
	return discoveryRefresh
}

async function discoveryVaultOwnership(entries) {
	const listed = new Set(entries.map((entry) => entry.url))
	const owned = new Map()
	if ( listed.size === 0 ) { return owned }
	const index = await getVaultVersionIndex()
	const savedSites = serveIPC.storeSites.store
	for ( const records of index.values() ) {
		for ( const record of records ) {
			const modNames = normalizedVaultModNames([...safeModArray(record.modNames), record.fileName])
			const saved = modNames.map((name) => savedSites[name]).find((url) => typeof url === 'string' && url.trim() !== '')
			const project = itchProjectURL(saved ?? record.sourceURL)
			if ( !listed.has(project) || !fs.existsSync(record.filePath) ) { continue }
			if ( !owned.has(project) ) { owned.set(project, new Set()) }
			owned.get(project).add(record.fileName.toLowerCase())
		}
	}
	return owned
}

function savedDiscoveryZIPs(entry, uploads, owned) {
	const names = owned.get(entry.url)
	return uploads.map((upload) => ({ ...upload, owned : names?.has(upload.fileName?.toLowerCase()) === true }))
}

function rememberDiscoveryZIPs(entry, uploads) {
	const projects = discoveryStore.get('projectFiles', {})
	const listed = discoveryStore.get('feed', {}).entries ?? []
	const next = Object.fromEntries(listed.filter(({ url }) => Object.hasOwn(projects, url)).map(({ url }) => [url, projects[url]]))
	next[entry.url] = uploads
	discoveryStore.set('projectFiles', next)
}

ipcMain.handle('discover:list', async (_, refresh = false) => {
	discoveryStore ??= new Store({ name : 'itch_discovery', clearInvalidConfig : true })
	let feed = discoveryStore.get('feed', { entries : [], refreshedAt : null })
	let error = null
	if ( refresh === true || feed.refreshedAt === null ) {
		try {
			feed = await refreshItchDiscovery(discoveryStore)
		} catch (err) {
			error = err.message
		}
	}
	const owned = await discoveryVaultOwnership(feed.entries)
	const projects = discoveryStore.get('projectFiles', {})
	const entries = feed.entries.map((entry) => {
		const files = savedDiscoveryZIPs(entry, projects[entry.url] ?? [], owned)
		const filesInVault = files.filter((file) => file.owned).length
		return {
			...entry,
			fileCount : files.length,
			filesInVault : files.length === 0 ? (owned.get(entry.url)?.size ?? 0) : filesInVault,
			owned : files.length !== 0 && filesInVault === files.length,
			zipSizes : files.map(({ size }) => size ?? null),
		}
	})
	return { ...feed, entries, error }
})
async function importDiscoveryZIP(filePath, project) {
	if ( path.extname(filePath).toLowerCase() !== '.zip' ) { throw new Error('Choose a Farming Simulator 25 mod ZIP.') }
	const metadata = inspectDirectVaultImport(filePath)
	if ( metadata.gameVersion !== 25 ) { throw new Error('This ZIP is not a Farming Simulator 25 mod.') }

	const name = normalizeVaultModName(metadata.modName)
	if ( !/^[a-z][a-z\d_]{0,199}$/iu.test(name) ) {
		throw new Error('Choose the ZIP with its original mod filename. Remove any browser-added suffix such as (1).')
	}
	const savedSource = serveIPC.storeSites.get(name, '').trim()
	const index = await getVaultVersionIndex()
	const conflictingSource = (index.get(`${name.toLowerCase()}.zip`) ?? [])
		.some((record) => record.sourceURL && itchProjectURL(record.sourceURL) !== project)
	if ( (savedSource && itchProjectURL(savedSource) !== project) || conflictingSource ) {
		throw new Error('This mod filename is already linked to another source. Check the ZIP and the existing Source URL in Mod Vault.')
	}

	const stored = await registerDirectVaultImport(filePath, { ...metadata, source : 'itch.io', sourceURL : project })
	return { fileName : stored.fileName, version : metadata.version }
}

function discoveryEntry(url) {
	const project = itchProjectURL(url)
	return discoveryStore?.get('feed', {}).entries?.find((listing) => listing.url === project)
}

ipcMain.handle('discover:fileInfo', async (_, url) => {
	const entry = discoveryEntry(url)
	return entry ? readDiscoveryFileInfo(entry.url, fetchWithTimeout) : null
})

async function storeDiscoveryZIP(filePath, project) {
	const stored = await withVaultMutation(() => importDiscoveryZIP(filePath, project), true)
	serveIPC.windowLib.sendToValidWindow('vault', 'vault:refresh')
	return stored
}

ipcMain.handle('discover:importZIP', async (event, url) => {
	const entry = discoveryEntry(url)
	if ( !entry ) { return { error : 'This project is no longer in the discovery list. Refresh and try again.' } }

	try {
		const choice = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
			title : `Choose the downloaded ZIP for ${entry.title}`,
			defaultPath : app.getPath('downloads'),
			filters : [{ name : 'Mod ZIP', extensions : ['zip'] }],
			properties : ['openFile'],
		})
		if ( choice.canceled || choice.filePaths.length === 0 ) { return null }
		return await storeDiscoveryZIP(choice.filePaths[0], entry.url)
	} catch (err) {
		serveIPC.log.warning('mod-vault', 'Discover Mods import failed', err.message)
		return { error : err.message }
	}
})

async function runDiscoveryDownloads(entry, projectFiles, uploads, signal, report) {
	const saved = []
	const failed = []
	for ( const [index, upload] of uploads.entries() ) {
		if ( signal.aborted ) { break }
		let folder
		const fileInfo = { current : index + 1, name : upload.name, totalFiles : uploads.length }
		try {
			// Each file has a fresh URL request and its own temporary directory.
			// eslint-disable-next-line no-await-in-loop
			folder = await fsPromise.mkdtemp(path.join(app.getPath('temp'), 'fsgma-discover-'))
			report({ ...fileInfo, stage : 'prepare' })
			// eslint-disable-next-line no-await-in-loop
			const url = await projectFiles.getDownloadURL(upload)
			// eslint-disable-next-line no-await-in-loop
			const filePath = await streamDiscoveryItchZIP(url, upload, folder, {
				onProgress : (downloaded, totalBytes) => report({ ...fileInfo, downloaded, stage : 'download', totalBytes }),
				signal,
			})
			signal.throwIfAborted()
			report({ ...fileInfo, stage : 'verify' })
			// eslint-disable-next-line no-await-in-loop
			const stored = await storeDiscoveryZIP(filePath, entry.url)
			saved.push(stored)
			upload.fileName = stored.fileName
			try {
				rememberDiscoveryZIPs(entry, projectFiles.uploads)
			} catch (err) {
				serveIPC.log.warning('mod-vault', 'Could not save discovery file names', err.message)
			}
		} catch (err) {
			if ( !signal.aborted ) { failed.push({ error : err.message, name : upload.name }) }
		} finally {
			// eslint-disable-next-line no-await-in-loop
			if ( folder ) { await fsPromise.rm(folder, { force : true, recursive : true }).catch(() => {}) }
		}
	}
	return { canceled : signal.aborted, failed, saved }
}

ipcMain.handle('discover:downloadZIP', async (event, url, uploadIds = null) => {
	const entry = discoveryEntry(url)
	if ( !entry ) { return { error : 'This project is no longer in the discovery list. Refresh and try again.' } }
	const sender = event.sender
	const senderId = sender.id
	if ( discoveryDownloads.has(senderId) ) { return { error : 'A discovery download is already running.' } }

	const controller = new AbortController()
	discoveryDownloads.set(senderId, controller)
	const abort = () => controller.abort()
	const report = (progress) => {
		if ( !sender.isDestroyed() ) { sender.send('discover:downloadProgress', progress) }
	}
	sender.once('destroyed', abort)
	try {
		const projectFiles = await prepareDiscoveryItchZIPs(entry.url, fetchWithTimeout, controller.signal)
		const previous = discoveryStore.get('projectFiles', {})[entry.url] ?? []
		for ( const upload of projectFiles.uploads ) {
			const known = previous.find(({ id, name }) => id === upload.id && name === upload.name)
			upload.fileName = known?.fileName ?? upload.fileName
		}
		rememberDiscoveryZIPs(entry, projectFiles.uploads)
		if ( uploadIds === null && projectFiles.uploads.length > 1 ) {
			const owned = await discoveryVaultOwnership([entry])
			controller.signal.throwIfAborted()
			return { choices : savedDiscoveryZIPs(entry, projectFiles.uploads, owned) }
		}

		const requested = new Set(Array.isArray(uploadIds) ? uploadIds : [])
		const uploads = uploadIds === null ? projectFiles.uploads : projectFiles.uploads.filter(({ id }) => requested.has(id))
		if ( uploadIds !== null && (uploads.length === 0 || uploads.length !== requested.size) ) {
			return { error : 'A selected ZIP is no longer listed. Open the picker again.' }
		}
		return await runDiscoveryDownloads(entry, projectFiles, uploads, controller.signal, report)
	} catch (err) {
		if ( controller.signal.aborted ) { return { canceled : true, failed : [], saved : [] } }
		serveIPC.log.warning('mod-vault', 'Discover Mods download failed', err.message)
		return { error : err.message }
	} finally {
		sender.removeListener('destroyed', abort)
		discoveryDownloads.delete(senderId)
	}
})
ipcMain.on('discover:cancelDownload', (event) => {
	discoveryDownloads.get(event.sender.id)?.abort()
})

ipcMain.on('discover:openProject', (_, url) => {
	const project = itchProjectURL(url)
	if ( project !== null ) { shell.openExternal(project) }
})

function newerVaultVersions(mod, filePath, index) {
	const gameVersion = mod.gameVersion ?? mod.fileDetail?.gameVersion
	const choices = (index.get(path.basename(filePath).toLowerCase()) ?? [])
		.filter((record) => {
			if ( compareModVersions(mod.modDesc?.version, record.version) !== -1 ) { return false }
			if ( gameVersion && record.gameVersions.length !== 0 && !record.gameVersions.includes(Number(gameVersion)) ) { return false }
			return fs.existsSync(record.filePath)
		})
		.sort((left, right) => compareModVersions(right.version, left.version) || String(right.updatedAt).localeCompare(String(left.updatedAt)))
	const seenVersions = new Set()
	return choices.filter(({ version }) => {
		const key = versionParts(version).join('.')
		if ( seenVersions.has(key) ) { return false }
		seenVersions.add(key)
		return true
	})
}

function assertCollectionVersionTarget(entry) {
	const folder = serveIPC.modCollect.mapCollectionToFolder(entry.collectionKey)
	const parent = sourceHashCacheKey(path.dirname(entry.targetPath))
	if ( typeof folder !== 'string' || !serveIPC.modFolders.has(folder) ||
		(parent !== sourceHashCacheKey(folder) && parent !== sourceHashCacheKey(path.join(folder, '_disabled'))) ||
		!fs.lstatSync(entry.targetPath).isFile() ) {
		throw new Error('The collection ZIP is no longer available. Reopen the version picker.')
	}
	if ( serveIPC.storeNote.get(`${entry.collectionKey}.notes_frozen`, false) ) {
		throw new Error('The collection is frozen. Unfreeze it before changing the mod version.')
	}
}

async function verifyCollectionVersionChoice(entry, version, isUpdate) {
	assertCollectionVersionTarget(entry)
	const originalHash = await sha256File(entry.targetPath)
	const selectedHash = entry.backupHash ?? await sha256File(entry.backupPath)
	const previousVersion = validateModZipIntegrity(entry.targetPath, { label : 'Current collection ZIP' }).version
	if ( compareModVersions(previousVersion, version) !== (isUpdate ? -1 : 1) ) {
		throw new Error('The installed version changed. Reopen the version picker.')
	}
	return { originalHash, previousVersion, selectedHash }
}

async function replaceWithVerifiedCollectionVersion(entry, currentBackup, { originalHash, selectedHash }) {
	if ( currentBackup.backupHash !== originalHash || await sha256File(currentBackup.backupPath) !== originalHash ) {
		throw new Error('The installed ZIP changed during backup. Reopen the version picker.')
	}
	await replaceCollectionZIP(entry.backupPath, entry.targetPath, async (stagedPath) => {
		if ( await sha256File(stagedPath) !== selectedHash ) {
			throw new Error('The selected Vault ZIP changed. Reopen the version picker.')
		}
		if ( await sha256File(entry.targetPath) !== originalHash ) {
			throw new Error('The installed ZIP changed during the operation. Reopen the version picker.')
		}
		assertCollectionVersionTarget(entry)
	})
}

// eslint-disable-next-line complexity
async function rollbackHistoryEntry(entry, onStage, choice) {
	if ( typeof entry?.backupPath !== 'string' || !fs.existsSync(entry.backupPath) ) {
		throw new Error('Rollback backup file was not found')
	}
	if ( typeof entry?.targetPath !== 'string' || !fs.existsSync(entry.targetPath) ) {
		throw new Error('Current mod ZIP was not found')
	}

	const isUpdate = choice?.kind === 'update'
	const rollbackIntegrity = validateModZipIntegrity(entry.backupPath, {
		expectedVersion : choice?.version ?? null,
		label           : isUpdate ? 'Vault update ZIP' : 'Rollback backup ZIP',
	})
	const checked = choice ? await verifyCollectionVersionChoice(entry, rollbackIntegrity.version, isUpdate) : null
	const previousVersion = checked?.previousVersion ?? entry.currentVersion ?? null
	const collectionName = entry.collectionName ?? 'updates'
	onStage('backup')
	const currentBackup = await backupModToLibrary(entry.targetPath, {
		collectionName,
		fileName  : path.basename(entry.targetPath),
		modName   : entry.modName ?? path.basename(entry.targetPath, '.zip'),
		source    : isUpdate ? 'Collection' : 'Rollback current',
		sourceURL : entry.sourceURL ?? null,
		version   : previousVersion,
	})
	if ( !currentBackup.didBackup ) { throw new Error('The current ZIP could not be backed up.') }
	onStage(isUpdate ? 'install' : 'restore')
	if ( checked ) {
		await replaceWithVerifiedCollectionVersion(entry, currentBackup, checked)
	} else {
		await replaceCollectionZIP(entry.backupPath, entry.targetPath)
	}
	const targetIntegrity = choice ? rollbackIntegrity : validateModZipIntegrity(entry.targetPath, {
		expectedVersion : rollbackIntegrity.version,
		label           : 'Restored collection ZIP',
	})

	return {
		backupHash     : currentBackup.backupHash,
		backupPath     : currentBackup.backupPath,
		collectionName : collectionName,
		currentVersion : targetIntegrity.version,
		fileName       : entry.fileName ?? path.basename(entry.targetPath),
		modName        : entry.modName ?? path.basename(entry.targetPath, '.zip'),
		previousVersion,
		rollbackHash   : entry.backupHash ?? null,
		rollbackPath   : entry.backupPath,
		rollbackVersion : rollbackIntegrity.version,
		sourceURL      : entry.sourceURL ?? null,
		targetPath     : entry.targetPath,
	}
}

function processModFoldersAndWait() {
	return new Promise((resolve) => {
		modQueueRunner.once('process-mods-done', () => { resolve() })
		processModFolders(true)
	})
}

async function refreshCollectionAfterUpdate() {
	// A scan already underway may have enumerated the collection before the ZIP was replaced.
	while ( serveIPC.isProcessing ) {
		// eslint-disable-next-line no-await-in-loop
		await new Promise((resolve) => { modQueueRunner.once('process-mods-done', resolve) })
	}
	funcLib.general.toggleFolderDirty()
	await processModFoldersAndWait()
	await modListPublicationAfterScan
}

// eslint-disable-next-line complexity
function cleanCollectionHistoryEntry(entry) {
	return {
		action           : entry.action ?? 'unknown',
		backupHash       : entry.backupHash ?? null,
		backupPath       : entry.backupPath ?? null,
		cleanupHash      : entry.cleanupHash ?? null,
		cleanupSize      : entry.cleanupSize ?? null,
		collectionName   : entry.collectionName ?? null,
		currentHash      : entry.currentHash ?? null,
		currentLibraryPath : entry.currentLibraryPath ?? null,
		currentVersion   : entry.currentVersion ?? null,
		fileName         : entry.fileName ?? null,
		integrityChecked : entry.integrityChecked ?? false,
		integrityVersion : entry.integrityVersion ?? null,
		modName          : entry.modName ?? null,
		previousVersion  : entry.previousVersion ?? null,
		replacedExisting : entry.replacedExisting ?? false,
		rollbackHash     : entry.rollbackHash ?? null,
		rollbackVersion  : entry.rollbackVersion ?? null,
		source           : entry.source ?? null,
		sourceURL        : entry.sourceURL ?? null,
		stagedPath       : entry.stagedPath ?? null,
		targetPath       : entry.targetPath ?? null,
		timestamp        : new Date().toISOString(),
	}
}

function addCollectionHistoryEntries(entries) {
	const cleanEntries = entries.map((entry) => cleanCollectionHistoryEntry(entry))
	if ( cleanEntries.length === 0 ) { return }
	const historyEntries = serveIPC.storeHistory.get('entries', [])
	serveIPC.storeHistory.set('entries', [...cleanEntries, ...historyEntries].slice(0, 1000))
	invalidateModLibrarySummary()
}

function addCollectionHistoryEntry(entry) {
	const historyEntries = serveIPC.storeHistory.get('entries', [])
	const cleanEntry = cleanCollectionHistoryEntry(entry)
	historyEntries.unshift(cleanEntry)
	serveIPC.storeHistory.set('entries', historyEntries.slice(0, 1000))
	invalidateModLibrarySummary()
}

function safeDownloadFileName(fileName) {
	const safeName = path.basename(fileName).replace(/["*/:<>?\\|]/g, '_')
	if ( safeName === '' || safeName === '.' || safeName === '..' ) { return 'github-update.zip' }
	return safeName
}

function safeDownloadFolderName(folderName) {
	if ( typeof folderName !== 'string' ) { return 'updates' }
	const safeName = folderName.replace(/["*/:<>?\\|]/g, '_').trim()
	if ( safeName === '' || safeName === '.' || safeName === '..' ) { return 'updates' }
	return safeName
}

async function getGitHubResolvedRepo(repoInfo, headers) {
	const repoURL      = `https://api.github.com/repos/${repoInfo.owner}/${repoInfo.repo}`
	const repoResponse = await fetchWithTimeout(repoURL, { headers })
	if ( repoResponse.ok ) {
		const repo = await repoResponse.json()
		const [owner, repoName] = repo.full_name.split('/')
		return {
			defaultBranch : repo.default_branch || 'main',
			htmlURL       : repo.html_url || `https://github.com/${owner}/${repoName}`,
			owner         : owner,
			repo          : repoName,
		}
	}

	return {
		defaultBranch : 'main',
		...repoInfo,
	}
}

function getGitHubRepoInfo(sourceURL) {
	try {
		const url = new URL(sourceURL)
		if ( url.protocol !== 'https:' ) { return null }
		if ( url.hostname.toLowerCase() !== 'github.com' ) { return null }

		const parts = url.pathname.split('/').filter((item) => item !== '')
		if ( parts.length < 2 ) { return null }

		return {
			htmlURL : `https://github.com/${parts[0]}/${parts[1]}`,
			owner   : parts[0],
			repo    : parts[1],
		}
	} catch {
		return null
	}
}

function getUpdateSourceInfo(sourceURL) {
	if ( typeof sourceURL !== 'string' || sourceURL.trim() === '' ) {
		return { canAutoDownload : false, label : 'Not configured', type : 'manual', url : '' }
	}

	try {
		const url = new URL(sourceURL.trim())
		if ( url.protocol !== 'https:' ) {
			return { canAutoDownload : false, label : 'Manual', type : 'manual', url : sourceURL.trim() }
		}
		url.hash = ''

		const host = url.hostname.toLowerCase().replace(/^www\./u, '')
		if ( host === 'github.com' && getGitHubRepoInfo(url.toString()) !== null ) {
			return { canAutoDownload : true, label : 'GitHub', type : 'github', url : url.toString() }
		}
		if ( host === 'kingmods.net' ) {
			return { canAutoDownload : false, label : 'KingMods', type : 'kingmods', url : url.toString() }
		}
		if ( host === 'itch.io' || host.endsWith('.itch.io') ) {
			return { canAutoDownload : false, label : 'itch.io', type : 'itch', url : url.toString() }
		}
		if ( host === 'farming-simulator.com' && url.searchParams.has('mod_id') ) {
			return { canAutoDownload : true, label : 'ModHub', type : 'modhub', url : url.toString() }
		}

		return { canAutoDownload : false, label : 'Manual web page', type : 'manual', url : url.toString() }
	} catch {
		return { canAutoDownload : false, label : 'Manual', type : 'manual', url : sourceURL.trim() }
	}
}

function updateSourceTypeLabel(sourceType) {
	if ( sourceType === 'modhub' ) { return 'ModHub' }
	if ( sourceType === 'github' ) { return 'GitHub' }
	if ( sourceType === 'kingmods' ) { return 'KingMods' }
	if ( sourceType === 'itch' ) { return 'itch.io' }
	return 'Manual'
}

const COLLECTION_MANIFEST_SCHEMA = 'fsg-mod-assistant.collection'
const COLLECTION_MANIFEST_VERSION = 1
const COLLECTION_SHARE_PREFIX = 'fsgma://collection/v1/'
const COLLECTION_SHARE_PREFIX_V2 = 'fsgma://collection/v2/'
const VAULT_RECOVERY_MANIFEST_SCHEMA = 'fsg-mod-assistant.vault-recovery'
const VAULT_RECOVERY_MANIFEST_VERSION = 1

function addVaultRecoverySource(sources, source) {
	if ( typeof source?.url !== 'string' || source.url.trim() === '' ) { return }
	const url = source.url.trim()
	if ( sources.some((entry) => entry.url === url) ) { return }
	sources.push({
		...source,
		type : typeof source.type === 'string' && source.type !== '' ? source.type : getUpdateSourceInfo(url).type,
		url,
	})
}

function vaultRecoverySources(record, cachedModHubMetadata = null) {
	const sources = []
	const sourceURL = typeof record.sourceURL === 'string' ? record.sourceURL.trim() : ''
	if ( sourceURL !== '' ) {
		addVaultRecoverySource(sources, {
			type : getUpdateSourceInfo(sourceURL).type,
			url  : sourceURL,
		})
	}

	for ( const modHubID of safeModArray(record.modHubIDs) ) {
		const metadata = getCachedModHubMetadata(modHubID, cachedModHubMetadata)
		addVaultRecoverySource(sources, {
			downloadURL : typeof metadata?.downloadURL === 'string' ? metadata.downloadURL : null,
			id          : modHubID,
			type        : 'modhub',
			url         : funcLib.general.doModHub(modHubID),
		})
		if ( typeof metadata?.downloadURL === 'string' && metadata.downloadURL !== '' ) {
			addVaultRecoverySource(sources, {
				id   : modHubID,
				type : 'modhub-download',
				url  : metadata.downloadURL,
			})
		}
	}

	return sources
}

function createVaultRecoveryManifest() {
	const records = getStoredModLibraryRecords()
	const cachedModHubMetadata = getModHubMetadataSnapshot()
	const mods = Object.values(records)
		.map((record) => {
			const sources = vaultRecoverySources(record, cachedModHubMetadata)
			return {
				authors      : safeModArray(record.authors),
				collections  : safeModArray(record.collections),
				fileName     : record.fileName ?? path.basename(record.filePath ?? ''),
				gameVersions : Array.isArray(record.gameVersions) ? record.gameVersions : [],
				hash         : record.hash ?? null,
				modHubIDs    : safeModArray(record.modHubIDs),
				names        : normalizedVaultModNames(Array.isArray(record.modNames) && record.modNames.length !== 0 ? record.modNames : record.fileName),
				size         : Number.isFinite(record.size) ? record.size : 0,
				sources,
				storedFilePath : record.filePath ?? null,
				updatedAt    : record.updatedAt ?? null,
				versions     : safeModArray(record.versions),
			}
		})
		.toSorted((left, right) => (left.names[0] ?? left.fileName).localeCompare(right.names[0] ?? right.fileName))

	return {
		exportedAt : new Date().toISOString(),
		modCount  : mods.length,
		mods,
		schema    : VAULT_RECOVERY_MANIFEST_SCHEMA,
		sourceCoverage : {
			modHub : mods.filter((mod) => mod.sources.some((source) => source.type === 'modhub')).length,
			other : mods.filter((mod) => mod.sources.some((source) => source.type !== 'modhub' && source.type !== 'modhub-download')).length,
			withAnySource : mods.filter((mod) => mod.sources.length !== 0).length,
			withoutSource : mods.filter((mod) => mod.sources.length === 0).length,
		},
		vaultFolder : modLibraryFolder(),
		version     : VAULT_RECOVERY_MANIFEST_VERSION,
	}
}

function vaultRecoveryManifestDefaultPath() {
	const stamp = new Date().toISOString().slice(0, 10)
	return path.join(serveIPC.storeSet.get('vaultModManifestExportFolder', modLibraryFolder()), `vault-mod-manifest-${stamp}.json`)
}

async function exportVaultRecoveryManifest(event) {
	const manifest = createVaultRecoveryManifest()
	const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
		defaultPath : vaultRecoveryManifestDefaultPath(),
		filters : [
			{ extensions : ['json'], name : 'Mod Manifest' },
			{ extensions : ['*'], name : 'All files' },
		],
		title : 'Export Mod Manifest',
	})
	if ( result.canceled || typeof result.filePath !== 'string' ) {
		return { cancelled : true, ok : true }
	}
	const filePath = result.filePath
	await fsPromise.mkdir(path.dirname(filePath), { recursive : true })
	await fsPromise.writeFile(filePath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
	serveIPC.storeSet.set('vaultModManifestExportFolder', path.dirname(filePath))
	return {
		filePath,
		modCount : manifest.modCount,
		ok       : true,
		sourceCoverage : manifest.sourceCoverage,
	}
}

const VAULT_ZIP_BACKUP_SCHEMA = 'fsg-mod-assistant.vault-zip-backup'
const VAULT_ZIP_BACKUP_VERSION = 1

function vaultBackupSourceURL(record = {}) {
	if ( typeof record.sourceURL === 'string' && record.sourceURL.trim() !== '' ) { return record.sourceURL.trim() }
	for ( const modName of normalizedVaultModNames(record.modNames ?? record.fileName) ) {
		const sourceURL = serveIPC.storeSites.get(modName, '')
		if ( typeof sourceURL === 'string' && sourceURL.trim() !== '' ) { return sourceURL.trim() }
	}
	return ''
}

function hasAutomaticVaultUpdateSource(record = {}) {
	if ( safeModArray(record.modHubIDs).length !== 0 ) { return true }
	const sourceURL = vaultBackupSourceURL(record)
	return sourceURL !== '' && getUpdateSourceInfo(sourceURL).canAutoDownload === true
}

function safeVaultBackupFileName(value) {
	const originalName = String(value ?? 'mod.zip').split(/[\\/]/u).at(-1) ?? 'mod.zip'
	let safeName = [...originalName].map((character) => {
		const codePoint = character.codePointAt(0)
		return /[<>:"/\\|?*]/u.test(character) || (codePoint !== undefined && codePoint < 32) ? '_' : character
	}).join('').replace(/[. ]+$/u, '').trim()
	if ( safeName === '' || safeName === '.' || safeName === '..' ) { safeName = 'mod.zip' }
	if ( /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(safeName) ) { safeName = `_${safeName}` }
	const zipBaseName = safeName.toLocaleLowerCase().endsWith('.zip') ? safeName.slice(0, -4) : safeName
	return `${zipBaseName.slice(0, 176)}.zip`
}

function sendVaultZipBackupProgress(event, progress) {
	if ( !event.sender.isDestroyed() ) { event.sender.send('vault:progress', { operation : 'vaultZipBackup', ...progress }) }
}

function sendVaultUpdateTaskProgress(event, progress) {
	if ( !event.sender.isDestroyed() ) { event.sender.send('vault:updateTaskProgress', progress) }
}

function vaultZipBackupRecord(hash, record, relativePath, size, backupMtimeMs) {
	return {
		authors       : safeModArray(record.authors),
		backupMtimeMs,
		fileName      : safeVaultBackupFileName(record.fileName),
		gameVersions  : Array.isArray(record.gameVersions) ? record.gameVersions : [],
		hash,
		modNames      : normalizedVaultModNames(record.modNames ?? record.fileName),
		relativePath,
		size,
		sourceURL     : vaultBackupSourceURL(record),
		verifiedAt    : new Date().toISOString(),
		versions      : safeModArray(record.versions),
	}
}

async function copyVaultBackupArchive(sourcePath, targetPath, expectedHash, onBytes = null) {
	const hash = crypto.createHash('sha256')
	let copiedBytes = 0
	const hashAndMeasure = new Transform({
		transform(chunk, _encoding, callback) {
			hash.update(chunk)
			copiedBytes += chunk.length
			onBytes?.(copiedBytes)
			callback(null, chunk)
		},
	})
	await pipeline(
		fs.createReadStream(sourcePath),
		hashAndMeasure,
		fs.createWriteStream(targetPath, { flags : 'wx' })
	)
	const actualHash = hash.digest('hex')
	if ( actualHash !== expectedHash ) {
		throw new Error(`Copied file hash mismatch: expected ${expectedHash}, received ${actualHash}.`)
	}
	return { copiedBytes, hash : actualHash }
}

async function inspectVaultZipBackupCandidate(storedHash, record) {
	if ( hasAutomaticVaultUpdateSource(record) ) { return { candidate : null, skipped : null } }
	const hash = storedHash.toLocaleLowerCase()
	if ( !/^[a-f\d]{64}$/u.test(hash) ) { return { candidate : null, skipped : { fileName : record.fileName ?? storedHash, reason : 'Invalid Vault hash.' } } }
	const sourcePath = record.filePath
	if ( typeof sourcePath !== 'string' || !fs.existsSync(sourcePath) ) { return { candidate : null, skipped : { fileName : record.fileName ?? storedHash, reason : 'Vault ZIP is missing.' } } }
	const sourceStat = await fsPromise.stat(sourcePath)
	if ( !sourceStat.isFile() ) { return { candidate : null, skipped : { fileName : record.fileName ?? storedHash, reason : 'Vault path is not a file.' } } }
	return { candidate : { hash, record, size : sourceStat.size, sourcePath }, skipped : null }
}

function createVaultZipBackupProgress(event, candidates, totalBytes) {
	let completedBytes = 0
	let lastProgressAt = 0
	return {
		addCompletedBytes : (size) => { completedBytes += size },
		emit(index, item = null, currentBytes = 0, force = false) {
			const now = Date.now()
			if ( !force && now - lastProgressAt < 250 ) { return }
			lastProgressAt = now
			const totalFiles = candidates.length
			const percent = totalBytes > 0 ? ((completedBytes + currentBytes) / totalBytes) * 100 : (totalFiles === 0 ? 100 : (index / totalFiles) * 100)
			const fileLabel = item === null ? '' : `: ${safeVaultBackupFileName(item.record.fileName)}`
			sendVaultZipBackupProgress(event, {
				current : index,
				label   : `Backing up unsupported-source ZIPs ${Math.min(index + 1, totalFiles)} of ${totalFiles}${fileLabel}`,
				total   : totalFiles,
				value   : Math.max(0, Math.min(100, percent)),
			})
		},
	}
}

async function isVaultZipBackupTargetVerified(targetPath, prior, hash, size) {
	if ( !fs.existsSync(targetPath) ) { return { verified : false, stat : null } }
	const stat = await fsPromise.stat(targetPath)
	const manifestMatches = stat.isFile() && prior?.hash === hash && prior.size === size && prior.backupMtimeMs === stat.mtimeMs
	const verified = manifestMatches || (stat.isFile() && stat.size === size && await sha256File(targetPath) === hash)
	return { verified, stat }
}

async function backupVaultZipCandidate(item, index, context) {
	const { backupFolder, filesRoot, existingFiles, backupFiles, progress } = context
	const { hash, record, size, sourcePath } = item
	const relativePath = path.join('files', hash, safeVaultBackupFileName(record.fileName))
	const targetPath = path.resolve(backupFolder, relativePath)
	if ( sameFileSystemPath(targetPath, filesRoot) || !isPathInsideFolder(targetPath, filesRoot) ) {
		progress.emit(index + 1, item, 0, true)
		return { error : { fileName : record.fileName ?? hash, reason : 'Unsafe backup path in manifest.' }, status : 'failed' }
	}
	try {
		await fsPromise.mkdir(path.dirname(targetPath), { recursive : true })
		let target = await isVaultZipBackupTargetVerified(targetPath, existingFiles.get(hash), hash, size)
		if ( target.verified ) {
			progress.addCompletedBytes(size)
			backupFiles.set(hash, vaultZipBackupRecord(hash, record, relativePath, size, target.stat.mtimeMs))
			progress.emit(index + 1, item, 0, true)
			return { status : 'existing' }
		}
		const temporaryPath = `${targetPath}.partial`
		await fsPromise.rm(temporaryPath, { force : true })
		const copyResult = await copyVaultBackupArchive(sourcePath, temporaryPath, hash, (currentBytes) => progress.emit(index, item, currentBytes))
		if ( copyResult.copiedBytes !== size ) { throw new Error(`The copied size changed during backup (${copyResult.copiedBytes} of ${size} bytes).`) }
		await fsPromise.rm(targetPath, { force : true })
		await fsPromise.rename(temporaryPath, targetPath)
		target = { stat : await fsPromise.stat(targetPath) }
		backupFiles.set(hash, vaultZipBackupRecord(hash, record, relativePath, size, target.stat.mtimeMs))
		progress.addCompletedBytes(size)
		progress.emit(index + 1, item, 0, true)
		return { status : 'copied' }
	} catch (err) {
		await fsPromise.rm(`${targetPath}.partial`, { force : true }).catch(() => {})
		serveIPC.log.warning('mod-vault', `Vault ZIP backup failed for ${JSON.stringify(record.fileName ?? hash)}`, err.message)
		progress.emit(index + 1, item, 0, true)
		return { error : { fileName : record.fileName ?? hash, reason : err.message }, status : 'failed' }
	}
}

async function readVaultZipBackupManifest(manifestPath) {
	if ( !fs.existsSync(manifestPath) ) { return null }
	const manifest = JSON.parse(await fsPromise.readFile(manifestPath))
	if ( manifest?.schema !== VAULT_ZIP_BACKUP_SCHEMA || manifest?.version !== VAULT_ZIP_BACKUP_VERSION || !Array.isArray(manifest.files) ) {
		throw new Error('The selected folder contains a different or damaged Vault backup manifest. Choose another folder or repair that backup first.')
	}
	return manifest
}

async function backupVaultModsWithoutAutomaticSourceImpl(event, backupFolder) {
	const startedAt = performance.now()
	if ( isPathInsideFolder(backupFolder, modLibraryFolder()) ) { throw new Error('Choose a backup folder outside the active Vault folder.') }
	const manifestPath = path.join(backupFolder, 'vault-zip-backup.json')
	const previousManifest = await readVaultZipBackupManifest(manifestPath)
	const existingFiles = new Map((previousManifest?.files ?? []).filter((item) => typeof item?.hash === 'string').map((item) => [item.hash, item]))
	const inspected = await Promise.all(Object.entries(getStoredModLibraryRecords()).map(([hash, record]) => inspectVaultZipBackupCandidate(hash, record)))
	const skippedMissing = inspected.map((result) => result.skipped).filter(Boolean)
	const candidates = inspected.map((result) => result.candidate).filter(Boolean)
	const totalBytes = candidates.reduce((sum, item) => sum + item.size, 0)
	const totalFiles = candidates.length
	const filesRoot = path.join(backupFolder, 'files')
	await fsPromise.mkdir(filesRoot, { recursive : true })
	const progress = createVaultZipBackupProgress(event, candidates, totalBytes)
	progress.emit(0, candidates[0] ?? null, 0, true)
	const errors = [...skippedMissing]
	const backupFiles = new Map(existingFiles)
	let copied = 0
	let alreadyPresent = 0
	await candidates.reduce(async (previous, item, index) => {
		await previous
		const result = await backupVaultZipCandidate(item, index, { backupFiles, backupFolder, existingFiles, filesRoot, progress })
		if ( result.status === 'copied' ) { copied++ }
		if ( result.status === 'existing' ) { alreadyPresent++ }
		if ( result.error ) { errors.push(result.error) }
	}, Promise.resolve())

	const manifest = {
		createdAt : previousManifest?.createdAt ?? new Date().toISOString(),
		files     : [...backupFiles.values()].toSorted((first, second) => first.fileName.localeCompare(second.fileName)),
		schema    : VAULT_ZIP_BACKUP_SCHEMA,
		scope     : 'Vault ZIP files without an automatic ModHub or GitHub update source; existing backup files are retained.',
		updatedAt : new Date().toISOString(),
		version   : VAULT_ZIP_BACKUP_VERSION,
	}
	const manifestTempPath = `${manifestPath}.partial`
	await fsPromise.writeFile(manifestTempPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
	await fsPromise.rename(manifestTempPath, manifestPath)
	progress.emit(totalFiles, null, 0, true)
	serveIPC.log.info('performance', `Vault unsupported-source ZIP backup took ${(performance.now() - startedAt).toFixed(1)} ms candidates=${totalFiles} copied=${copied} existing=${alreadyPresent} errors=${errors.length} bytes=${totalBytes}`)
	return {
		alreadyPresent,
		backupFolder,
		copied,
		errors,
		manifestPath,
		modCount : candidates.length + skippedMissing.length,
		ok       : errors.length === 0,
		totalFiles,
		totalBytes,
	}
}

async function backupVaultModsWithoutAutomaticSource(event) {
	const dialogResult = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
		defaultPath : serveIPC.storeSet.get('vaultZipBackupFolder', app.getPath('documents')),
		properties  : ['openDirectory', 'createDirectory'],
		title       : 'Choose Vault ZIP backup folder',
	})
	if ( dialogResult.canceled || typeof dialogResult.filePaths[0] !== 'string' ) { return { cancelled : true, ok : true } }
	const backupFolder = path.resolve(dialogResult.filePaths[0])
	if ( isPathInsideFolder(backupFolder, modLibraryFolder()) ) {
		throw new Error('Choose a backup folder outside the active Vault folder.')
	}
	serveIPC.storeSet.set('vaultZipBackupFolder', backupFolder)
	return withVaultMutation(() => backupVaultModsWithoutAutomaticSourceImpl(event, backupFolder), true)
}

function vaultRecoveryManifestURLs(manifest) {
	if ( manifest?.schema !== VAULT_RECOVERY_MANIFEST_SCHEMA || manifest?.version !== VAULT_RECOVERY_MANIFEST_VERSION ) {
		throw new Error('This is not a supported FSG Mod Assistant Mod Manifest.')
	}
	if ( !Array.isArray(manifest.mods) ) { throw new Error('The Mod Manifest has no readable mod list.') }
	if ( manifest.mods.length > 10000 ) { throw new Error('The Mod Manifest contains too many entries.') }

	const urls = new Set()
	let skipped = 0
	for ( const mod of manifest.mods ) {
		if ( !Array.isArray(mod?.sources) ) { skipped++; continue }
		const supported = mod.sources
			.map((source) => typeof source?.url === 'string' ? source.url.trim() : '')
			.filter((url) => url !== '')
			.find((url) => {
				try {
					require('./lib/vaultImportService').parseImportURL(url)
					return true
				} catch {
					return false
				}
			})
		if ( typeof supported === 'string' ) {
			urls.add(supported)
		} else {
			skipped++
		}
	}
	return { skipped, urls : [...urls] }
}

async function importVaultRecoveryManifest(event) {
	if ( directVaultImports.busy ) { throw new Error('An import is already running.') }
	const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
		defaultPath : serveIPC.storeSet.get('vaultModManifestImportFolder', modLibraryFolder()),
		filters : [
			{ extensions : ['json'], name : 'Mod Manifest' },
			{ extensions : ['*'], name : 'All files' },
		],
		properties : ['openFile'],
		title      : 'Import Mod Manifest',
	})
	if ( result.canceled ) { return null }
	const filePath = result.filePaths[0]
	serveIPC.storeSet.set('vaultModManifestImportFolder', path.dirname(filePath))
	const manifest = JSON.parse(await fsPromise.readFile(filePath))
	const { skipped, urls } = vaultRecoveryManifestURLs(manifest)
	if ( urls.length === 0 ) {
		throw new Error('The Mod Manifest was loaded, but no supported ModHub or GitHub source URLs were found. There is nothing this screen can automatically redownload.')
	}
	directImportProgress(event)({
		completed : 0,
		label     : `Loaded Mod Manifest with ${manifest.modCount ?? manifest.mods.length} Vault mod entries. Resolving ${urls.length} supported source URL${urls.length === 1 ? '' : 's'}...`,
		total     : urls.length,
	})
	const review = await directVaultImports.resolve(event.sender.id, urls.join('\n'), directImportProgress(event), {
		maxLinks    : 10000,
		sourceLabel : 'Mod Manifest sources',
	})
	return {
		...review,
		filePath,
		manifestCount : manifest.modCount ?? manifest.mods.length,
		sourceCount   : urls.length,
		skipped,
	}
}

function collectionManifestSources(modRecord) {
	const sources = []
	const modName = modRecord.fileDetail.shortName
	const sourceURL = serveIPC.storeSites.get(modName, null)
	const modHub = serveIPC.modCollect.modHubFullRecord(modRecord)

	if ( modHub.id !== null ) {
		sources.push({ id : modHub.id, type : 'modhub', url : funcLib.general.doModHub(modHub.id) })
	}
	if ( typeof sourceURL === 'string' && sourceURL !== '' ) {
		const sourceType = getUpdateSourceInfo(sourceURL).type
		if ( !sources.some((source) => source.url === sourceURL) ) {
			sources.push({ type : sourceType, url : sourceURL })
		}
	}
	return sources
}

function createCollectionManifest(collectionKey) {
	if ( typeof collectionKey !== 'string' || !serveIPC.modCollect.collections.has(collectionKey) ) {
		throw new Error('Choose a monitored collection to export.')
	}

	const collection = serveIPC.modCollect.getModCollection(collectionKey)
	const collectionName = serveIPC.modCollect.mapCollectionToName(collectionKey) ?? collectionKey
	const mods = Object.values(collection?.mods ?? {})
		.filter((modRecord) => modRecord?.fileDetail?.isFolder !== true && modRecord?.fileDetail?.isMod !== false)
		.map((modRecord) => ({
			fileName : path.basename(modRecord.fileDetail.fullPath),
			name     : modRecord.fileDetail.shortName,
			sources  : collectionManifestSources(modRecord),
			version  : modRecord.modDesc.version ?? null,
		}))
		.toSorted((left, right) => left.name.localeCompare(right.name))

	return {
		collection : { name : collectionName },
		exportedAt : new Date().toISOString(),
		gameVersion : serveIPC.storeNote.get(`${collectionKey}.notes_version`, serveIPC.storeSet.get('game_version')),
		mods,
		schema  : COLLECTION_MANIFEST_SCHEMA,
		version : COLLECTION_MANIFEST_VERSION,
	}
}

const GOOGLE_DRIVE_CLIENT_ID_ENV = 'FSGMA_GOOGLE_DRIVE_CLIENT_ID'
const GOOGLE_DRIVE_CLIENT_SECRET_ENV = 'FSGMA_GOOGLE_DRIVE_CLIENT_SECRET'
const GOOGLE_DRIVE_DEVICE_CLIENT_SECRET_ENV = 'FSGMA_GOOGLE_DRIVE_DEVICE_CLIENT_SECRET'
const GOOGLE_DRIVE_DEVICE_MAX_POLL_MS = 30 * 60 * 1000
const GOOGLE_DRIVE_DESKTOP_AUTH_TIMEOUT_MS = 5 * 60 * 1000
const GOOGLE_DRIVE_COLLECTION_FOLDER_NAME = 'FSG Mod Assistant Collection Links'

function configuredGoogleClientID({ storeKey, envKey, buildInfoKey }) {
	const storedClientID = serveIPC.storeDrive.get(storeKey, '')
	if ( typeof storedClientID === 'string' && storedClientID.trim() !== '' ) { return storedClientID.trim() }
	if ( typeof process.env[envKey] === 'string' && process.env[envKey].trim() !== '' ) {
		return process.env[envKey].trim()
	}
	return String(appBuildInfo[buildInfoKey] ?? '').trim()
}

function configuredGoogleSecret({ storeKey, envKey, buildInfoKey }) {
	const storedSecret = serveIPC.storeDrive.get(storeKey, '')
	if ( typeof storedSecret === 'string' && storedSecret.trim() !== '' ) { return storedSecret.trim() }
	if ( typeof process.env[envKey] === 'string' && process.env[envKey].trim() !== '' ) {
		return process.env[envKey].trim()
	}
	if ( typeof buildInfoKey !== 'string' || buildInfoKey === '' ) { return '' }
	return String(appBuildInfo[buildInfoKey] ?? '').trim()
}

function googleDriveClientID() {
	return configuredGoogleClientID({
		buildInfoKey : 'googleDriveClientID',
		envKey       : GOOGLE_DRIVE_CLIENT_ID_ENV,
		storeKey     : 'clientID',
	})
}

function googleDriveClientSecret() {
	return configuredGoogleSecret({
		buildInfoKey : 'googleDriveClientSecret',
		envKey       : GOOGLE_DRIVE_CLIENT_SECRET_ENV,
		storeKey     : 'clientSecret',
	})
}

function googleDriveDeviceClientID() {
	return configuredGoogleClientID({
		buildInfoKey : 'googleDriveDeviceClientID',
		envKey       : 'FSGMA_GOOGLE_DRIVE_DEVICE_CLIENT_ID',
		storeKey     : 'deviceClientID',
	})
}

function googleDriveDeviceClientSecret() {
	return configuredGoogleSecret({
		buildInfoKey : null,
		envKey       : GOOGLE_DRIVE_DEVICE_CLIENT_SECRET_ENV,
		storeKey     : 'deviceClientSecret',
	})
}

function googleDriveActiveClientID(tokens = null) {
	if ( typeof tokens?.clientID === 'string' && tokens.clientID !== '' ) { return tokens.clientID }
	return googleDriveClientID() || googleDriveDeviceClientID()
}

function googleDriveActiveClientSecret(tokens = null) {
	if ( typeof tokens?.clientSecret === 'string' && tokens.clientSecret !== '' ) { return tokens.clientSecret }
	return googleDriveClientSecret() || googleDriveDeviceClientSecret()
}

function googleDriveStatus() {
	const clientID = googleDriveClientID()
	const clientSecret = googleDriveClientSecret()
	const deviceClientID = googleDriveDeviceClientID()
	const deviceClientSecret = googleDriveDeviceClientSecret()
	const tokens = serveIPC.storeDrive.get('tokens', null)
	if ( clientID === '' && deviceClientID === '' && typeof tokens?.refreshToken !== 'string' ) {
		return {
			configured : false,
			linked     : false,
			message    : `Google Drive sharing needs a Desktop OAuth client ID. Set ${GOOGLE_DRIVE_CLIENT_ID_ENV} for development builds.`,
			state      : 'not_configured',
		}
	}
	if ( clientID !== '' && clientSecret === '' && typeof tokens?.refreshToken !== 'string' ) {
		return {
			configured : false,
			linked     : false,
			message    : `Google Drive sharing needs the Desktop OAuth client secret. Set ${GOOGLE_DRIVE_CLIENT_SECRET_ENV} for development builds.`,
			state      : 'not_configured',
		}
	}
	if ( clientID === '' && deviceClientID !== '' && deviceClientSecret === '' && typeof tokens?.refreshToken !== 'string' ) {
		return {
			configured : false,
			linked     : false,
			message    : `Google Drive device fallback needs ${GOOGLE_DRIVE_DEVICE_CLIENT_SECRET_ENV}.`,
			state      : 'not_configured',
		}
	}
	if ( typeof tokens?.refreshToken === 'string' && tokens.refreshToken !== '' ) {
		const isExpired = Number.isFinite(tokens.expiresAt) && tokens.expiresAt <= Date.now() + 60000
		const linkedMessage = 'Google Drive is linked. Copied links will be shortened and sent to your Google Drive as a sharing location. This is ONLY used for shortened link sharing.'
		return {
			configured : true,
			expiresAt  : Number.isFinite(tokens.expiresAt) ? tokens.expiresAt : null,
			linked     : true,
			message    : linkedMessage,
			state      : isExpired ? 'token_expired' : 'linked',
		}
	}
	return {
		configured : true,
		linked     : false,
		message    : 'Google Drive is ready to link.',
		state      : 'not_linked',
	}
}

function storeGoogleDriveTokens(
	tokenPayload,
	previousTokens = {},
	clientID = googleDriveActiveClientID(previousTokens),
	clientSecret = googleDriveActiveClientSecret(previousTokens)
) {
	const refreshToken = tokenPayload.refresh_token ?? previousTokens.refreshToken ?? null
	if ( typeof tokenPayload.access_token !== 'string' || tokenPayload.access_token === '' ) {
		throw new Error('Google did not return an access token.')
	}
	if ( typeof refreshToken !== 'string' || refreshToken === '' ) {
		throw new Error('Google did not return a refresh token. Disconnect Google Drive and link it again.')
	}
	const expiresInMS = Number.isFinite(Number(tokenPayload.expires_in)) ? Number(tokenPayload.expires_in) * 1000 : 3600000
	const tokens = {
		accessToken  : tokenPayload.access_token,
		clientID,
		clientSecret,
		expiresAt    : Date.now() + expiresInMS,
		refreshToken,
		tokenType    : tokenPayload.token_type ?? 'Bearer',
	}
	serveIPC.storeDrive.set('tokens', tokens)
	return tokens
}

async function googleTokenRequest(body) {
	const response = await fetch(GOOGLE_TOKEN_URL, {
		body,
		headers : { 'content-type' : 'application/x-www-form-urlencoded' },
		method  : 'POST',
	})
	const text = await response.text()
	let payload
	try {
		payload = JSON.parse(text)
	} catch {
		payload = { error_description : text }
	}
	if ( !response.ok ) {
		throw new Error(payload.error_description ?? payload.error ?? `Google token request failed with HTTP ${response.status}`)
	}
	serveIPC.log.info('google-drive', `Google token request succeeded grant=${body.get('grant_type')}`)
	return payload
}

async function googleDeviceCodeRequest(body) {
	const response = await fetch(GOOGLE_DEVICE_CODE_URL, {
		body,
		headers : { 'content-type' : 'application/x-www-form-urlencoded' },
		method  : 'POST',
	})
	const text = await response.text()
	let payload
	try {
		payload = JSON.parse(text)
	} catch {
		payload = { error_description : text }
	}
	if ( !response.ok ) {
		throw new Error(payload.error_description ?? payload.error ?? `Google device-code request failed with HTTP ${response.status}`)
	}
	return payload
}

async function googleDeviceTokenPoll(body) {
	const response = await fetch(GOOGLE_TOKEN_URL, {
		body,
		headers : { 'content-type' : 'application/x-www-form-urlencoded' },
		method  : 'POST',
	})
	const text = await response.text()
	let payload
	try {
		payload = JSON.parse(text)
	} catch {
		payload = { error_description : text }
	}
	return { ok : response.ok, payload }
}

function waitMS(ms) {
	return new Promise((resolve) => { setTimeout(resolve, ms) })
}

async function refreshGoogleDriveAccessToken(tokens) {
	const clientID = googleDriveActiveClientID(tokens)
	const clientSecret = googleDriveActiveClientSecret(tokens)
	serveIPC.log.info('google-drive', 'Refreshing Google Drive access token')
	const payload = await googleTokenRequest(buildRefreshTokenBody({ clientID, clientSecret, refreshToken : tokens.refreshToken }))
	return storeGoogleDriveTokens(payload, tokens, clientID, clientSecret).accessToken
}

async function googleDriveAccessToken() {
	const tokens = serveIPC.storeDrive.get('tokens', null)
	if ( typeof tokens?.accessToken !== 'string' || typeof tokens?.refreshToken !== 'string' ) {
		throw new Error('Google Drive is not linked yet.')
	}
	if ( Number.isFinite(tokens.expiresAt) && tokens.expiresAt > Date.now() + 60000 ) {
		return tokens.accessToken
	}
	return refreshGoogleDriveAccessToken(tokens)
}

async function googleDriveFetch(url, options = {}, retry = true) {
	const accessToken = await googleDriveAccessToken()
	const response = await fetch(url, {
		...options,
		headers : {
			...(options.headers ?? {}),
			authorization : `Bearer ${accessToken}`,
		},
	})
	if ( response.status === 401 && retry ) {
		const tokens = serveIPC.storeDrive.get('tokens', null)
		if ( tokens !== null ) { await refreshGoogleDriveAccessToken(tokens) }
		return googleDriveFetch(url, options, false)
	}
	return response
}

async function googleDriveJSONResponse(response, fallbackMessage) {
	const text = await response.text()
	let payload
	try {
		payload = JSON.parse(text)
	} catch {
		payload = { error : { message : text } }
	}
	if ( !response.ok ) {
		throw new Error(payload.error?.message ?? fallbackMessage ?? `Google Drive request failed with HTTP ${response.status}`)
	}
	return payload
}

function googleDriveQueryText(value) {
	return String(value).replace(/\\/gu, '\\\\').replace(/'/gu, '\\\'')
}

async function findDriveCollectionFolder() {
	const query = [
		'mimeType = \'application/vnd.google-apps.folder\'',
		'trashed = false',
		`name = '${googleDriveQueryText(GOOGLE_DRIVE_COLLECTION_FOLDER_NAME)}'`,
		'appProperties has { key=\'fsgModAssistant\' and value=\'collection-link-folder\' }',
	].join(' and ')
	const response = await googleDriveFetch(driveFilesURL({
		fields : ['files(id,name)'],
		query,
	}))
	const payload = await googleDriveJSONResponse(response, `Google Drive folder lookup failed with HTTP ${response.status}`)
	const folders = Array.isArray(payload.files) ? payload.files : []
	return folders.find((folder) => typeof folder.id === 'string' && folder.id !== '') ?? null
}

async function createDriveCollectionFolder() {
	const response = await googleDriveFetch(driveCreateURL({ fields : ['id', 'name'] }), {
		body    : JSON.stringify(driveFolderMetadata({ name : GOOGLE_DRIVE_COLLECTION_FOLDER_NAME })),
		headers : { 'content-type' : 'application/json; charset=UTF-8' },
		method  : 'POST',
	})
	const payload = await googleDriveJSONResponse(response, `Google Drive folder creation failed with HTTP ${response.status}`)
	if ( typeof payload.id !== 'string' || payload.id === '' ) { throw new Error('Google Drive did not return a folder ID.') }
	serveIPC.log.info('google-drive', `Drive collection link folder created folderID=${JSON.stringify(payload.id)}`)
	return payload
}

async function ensureDriveCollectionFolder() {
	const existingFolder = await findDriveCollectionFolder()
	if ( existingFolder !== null ) {
		serveIPC.log.info('google-drive', `Drive collection link folder found folderID=${JSON.stringify(existingFolder.id)}`)
		return existingFolder.id
	}
	const createdFolder = await createDriveCollectionFolder()
	return createdFolder.id
}

async function setDriveManifestReadableByLink(fileID) {
	const permissionResponse = await googleDriveFetch(drivePermissionURL(fileID), {
		body    : JSON.stringify(driveAnyoneReaderPermission()),
		headers : { 'content-type' : 'application/json; charset=UTF-8' },
		method  : 'POST',
	})
	await googleDriveJSONResponse(permissionResponse, `Google Drive sharing failed with HTTP ${permissionResponse.status}`)
	serveIPC.log.info('google-drive', `Drive manifest sharing permission created fileID=${JSON.stringify(fileID)}`)
}

async function uploadCollectionManifestToDrive(manifest) {
	if ( !googleDriveStatus().linked ) { throw new Error('Link Google Drive before copying a short Drive link.') }
	serveIPC.log.info('google-drive', `Uploading collection manifest to Drive collection=${JSON.stringify(manifest.collection?.name ?? 'Shared collection')} mods=${manifest.mods.length}`)
	const folderID = await ensureDriveCollectionFolder()
	const metadata = driveManifestMetadata({
		appProperties : {
			collection : manifest.collection?.name ?? 'Shared collection',
			gameVersion : String(manifest.gameVersion ?? ''),
		},
		name : `${safeDownloadFolderName(manifest.collection?.name ?? 'Shared collection')}.fsgcollection.json`,
		parents : [folderID],
	})
	const multipart = driveMultipartBody({ manifest, metadata })
	const uploadResponse = await googleDriveFetch(driveUploadURL(), {
		body    : multipart.body,
		headers : { 'content-type' : multipart.contentType },
		method  : 'POST',
	})
	const uploadPayload = await googleDriveJSONResponse(uploadResponse, `Google Drive upload failed with HTTP ${uploadResponse.status}`)
	const fileID = uploadPayload.id
	if ( typeof fileID !== 'string' || fileID === '' ) { throw new Error('Google Drive did not return a file ID.') }
	serveIPC.log.info('google-drive', `Drive manifest upload complete fileID=${JSON.stringify(fileID)} folderID=${JSON.stringify(folderID)} collection=${JSON.stringify(manifest.collection?.name ?? 'Shared collection')}`)
	await setDriveManifestReadableByLink(fileID)
	return {
		fileID,
		link : createDriveCollectionLink(fileID),
		webViewLink : uploadPayload.webViewLink ?? null,
	}
}

async function downloadDriveCollectionManifest(fileID) {
	const publicURL = `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileID)}`
	serveIPC.log.info('google-drive', `Downloading Drive collection manifest fileID=${JSON.stringify(fileID)} auth=${googleDriveStatus().linked}`)
	const response = googleDriveStatus().linked ?
		await googleDriveFetch(driveDownloadURL(fileID)) :
		await fetch(publicURL)
	const text = await response.text()
	if ( !response.ok ) {
		throw new Error(`Google Drive manifest download failed with HTTP ${response.status}.`)
	}
	serveIPC.log.info('google-drive', `Drive collection manifest downloaded fileID=${JSON.stringify(fileID)} bytes=${text.length}`)
	return parseCollectionManifestText(text)
}

function googleDriveAuthCallbackHTML(statusText) {
	return `<!doctype html><html><head><meta charset="utf-8"><title>FSG Mod Assistant</title></head><body style="background:#202428;color:#d9e2ef;font-family:system-ui,sans-serif;padding:2rem;"><h1>FSG Mod Assistant</h1><p>${statusText}</p><p>You can close this browser tab and return to FSG Mod Assistant.</p></body></html>`
}

async function startGoogleDriveLoopbackAuth(state) {
	let settled = false
	let timeout = null
	let codeResolve
	let codeReject
	const codePromise = new Promise((resolve, reject) => {
		codeResolve = resolve
		codeReject = reject
	})
	const server = http.createServer((request, response) => {
		try {
			const requestURL = new URL(request.url, `http://${request.headers.host}`)
			const error = requestURL.searchParams.get('error')
			const code = requestURL.searchParams.get('code')
			const returnedState = requestURL.searchParams.get('state')
			if ( error !== null ) { throw new Error(`Google Drive sign-in failed: ${error}`) }
			if ( returnedState !== state ) { throw new Error('Google Drive sign-in state did not match.') }
			if ( typeof code !== 'string' || code === '' ) { throw new Error('Google Drive did not return an authorization code.') }
			response.writeHead(200, { 'content-type' : 'text/html; charset=utf-8' })
			response.end(googleDriveAuthCallbackHTML('Google Drive sign-in is complete.'))
			if ( !settled ) {
				settled = true
				clearTimeout(timeout)
				server.close()
				codeResolve(code)
			}
		} catch (err) {
			response.writeHead(400, { 'content-type' : 'text/html; charset=utf-8' })
			response.end(googleDriveAuthCallbackHTML('Google Drive sign-in was not completed.'))
			if ( !settled ) {
				settled = true
				clearTimeout(timeout)
				server.close()
				codeReject(err)
			}
		}
	})
	await new Promise((resolve, reject) => {
		server.once('error', reject)
		server.listen(0, '127.0.0.1', resolve)
	})
	const address = server.address()
	if ( typeof address !== 'object' || address === null || !Number.isFinite(address.port) ) {
		server.close()
		throw new Error('Could not start Google Drive sign-in callback listener.')
	}
	timeout = setTimeout(() => {
		if ( !settled ) {
			settled = true
			server.close()
			codeReject(new Error('Google Drive sign-in timed out.'))
		}
	}, GOOGLE_DRIVE_DESKTOP_AUTH_TIMEOUT_MS)
	return {
		codePromise,
		redirectURI : `http://127.0.0.1:${address.port}`,
	}
}

async function linkGoogleDriveDesktop() {
	const clientID = googleDriveClientID()
	if ( clientID === '' ) { throw new Error(`Google Drive sharing needs a Desktop OAuth client ID. Set ${GOOGLE_DRIVE_CLIENT_ID_ENV} for development builds.`) }
	const clientSecret = googleDriveClientSecret()
	if ( clientSecret === '' ) { throw new Error(`Google Drive sharing needs the Desktop OAuth client secret. Set ${GOOGLE_DRIVE_CLIENT_SECRET_ENV} for development builds.`) }
	serveIPC.log.info('google-drive', 'Starting Google Drive desktop loopback link flow')
	const state = crypto.randomBytes(18).toString('base64url')
	const codeVerifier = createPKCEVerifier()
	const codeChallenge = createPKCEChallenge(codeVerifier)
	const { codePromise, redirectURI } = await startGoogleDriveLoopbackAuth(state)
	const authURL = buildDriveAuthURL({ clientID, codeChallenge, redirectURI, state })
	serveIPC.windowLib.sendToValidWindow('manifest', 'manifest:driveAuthURL', { authURL })
	await shell.openExternal(authURL)
	serveIPC.log.info('google-drive', `Google Drive desktop loopback flow waiting redirectURI=${JSON.stringify(redirectURI)}`)
	const code = await codePromise
	const payload = await googleTokenRequest(buildAuthCodeTokenBody({ clientID, clientSecret, code, codeVerifier, redirectURI }))
	storeGoogleDriveTokens(payload, {}, clientID, clientSecret)
	serveIPC.log.info('google-drive', 'Google Drive desktop loopback link flow completed')
	return googleDriveStatus()
}

async function linkGoogleDriveDevice() {
	const clientID = googleDriveDeviceClientID()
	const clientSecret = googleDriveDeviceClientSecret()
	if ( clientID === '' || clientSecret === '' ) { return googleDriveStatus() }
	serveIPC.log.info('google-drive', 'Starting Google Drive device-code link flow')
	const devicePayload = await googleDeviceCodeRequest(buildDeviceCodeBody({ clientID }))
	const userCode = devicePayload.user_code
	const verificationURL = devicePayload.verification_url
	const verificationURLComplete = devicePayload.verification_url_complete
	const deviceCode = devicePayload.device_code
	if ( typeof userCode !== 'string' || typeof verificationURL !== 'string' || typeof deviceCode !== 'string' ) {
		throw new Error('Google did not return a complete device sign-in code.')
	}
	const expiresInMS = Math.min(Number(devicePayload.expires_in ?? 1800) * 1000, GOOGLE_DRIVE_DEVICE_MAX_POLL_MS)
	let intervalMS = Math.max(Number(devicePayload.interval ?? 5), 5) * 1000
	clipboard.writeText(userCode)
	const openURL = typeof verificationURLComplete === 'string' && verificationURLComplete !== '' ? verificationURLComplete : verificationURL
	serveIPC.windowLib.sendToValidWindow('manifest', 'manifest:driveDeviceCode', { userCode, verificationURL, openURL })
	await shell.openExternal(openURL)
	serveIPC.log.info('google-drive', `Google Drive device-code flow waiting userCode=${JSON.stringify(userCode)} verificationURL=${JSON.stringify(verificationURL)} openURL=${JSON.stringify(openURL)} expiresInMS=${expiresInMS} intervalMS=${intervalMS}`)
	const startedAt = Date.now()
	let pendingLogged = false
	// Polling Google's device-code endpoint is intentionally sequential; Google controls the required interval.
	/* eslint-disable no-await-in-loop */
	while ( Date.now() - startedAt < expiresInMS ) {
		await waitMS(intervalMS)
		const tokenResponse = await googleDeviceTokenPoll(buildDeviceTokenBody({ clientID, clientSecret, deviceCode }))
		if ( tokenResponse.ok ) {
			storeGoogleDriveTokens(tokenResponse.payload, {}, clientID, clientSecret)
			serveIPC.log.info('google-drive', 'Google Drive device-code link flow completed')
			return googleDriveStatus()
		}
		const error = tokenResponse.payload.error
		if ( error === 'authorization_pending' ) {
			if ( !pendingLogged ) {
				serveIPC.log.info('google-drive', 'Google Drive device-code flow is still waiting for browser approval')
				pendingLogged = true
			}
			continue
		}
		if ( error === 'slow_down' ) {
			intervalMS += 5000
			serveIPC.log.info('google-drive', `Google Drive device-code flow slowed polling intervalMS=${intervalMS}`)
			continue
		}
		serveIPC.log.warning('google-drive', `Google Drive device-code token poll failed error=${JSON.stringify(error)} description=${JSON.stringify(tokenResponse.payload.error_description ?? '')}`)
		if ( error === 'access_denied' ) { throw new Error('Google Drive sign-in was denied.') }
		if ( error === 'expired_token' ) { throw new Error('Google Drive sign-in code expired. Try Link Drive again.') }
		throw new Error(tokenResponse.payload.error_description ?? error ?? 'Google Drive sign-in failed.')
	}
	/* eslint-enable no-await-in-loop */
	throw new Error('Google Drive sign-in timed out.')
}

async function linkGoogleDrive() {
	try {
		return await linkGoogleDriveDesktop()
	} catch (err) {
		if ( googleDriveDeviceClientID() === '' || googleDriveDeviceClientSecret() === '' ) {
			throw err
		}
		serveIPC.log.warning('google-drive', `Google Drive desktop loopback flow failed; trying device fallback error=${JSON.stringify(err.message)}`)
		return linkGoogleDriveDevice()
	}
}

async function openGoogleDriveURLInEdge(url) {
	const isDeviceURL = typeof url === 'string' && url.startsWith('https://www.google.com/device')
	const isOAuthURL = typeof url === 'string' && url.startsWith('https://accounts.google.com/o/oauth2/v2/auth?')
	if ( !isDeviceURL && !isOAuthURL ) {
		throw new Error('Only Google Drive sign-in URLs can be opened in Edge from this screen.')
	}
	const edgeURL = process.platform === 'win32' ? `microsoft-edge:${url}` : url
	await shell.openExternal(edgeURL)
	serveIPC.log.info('google-drive', `Opened Google Drive sign-in URL in Edge url=${JSON.stringify(url)}`)
	return { ok : true }
}

function disconnectGoogleDrive() {
	serveIPC.storeDrive.delete('tokens')
	serveIPC.log.info('google-drive', 'Google Drive disconnected')
	return googleDriveStatus()
}

function validateCollectionManifest(manifest) {
	if ( manifest?.schema !== COLLECTION_MANIFEST_SCHEMA || manifest?.version !== COLLECTION_MANIFEST_VERSION ) {
		throw new Error('This is not a supported FSG Mod Assistant collection manifest.')
	}
	if ( !Array.isArray(manifest.mods) ) { throw new Error('The collection manifest has no readable mod list.') }
	if ( manifest.mods.length > 5000 ) { throw new Error('The collection manifest contains too many entries.') }

	const mods = manifest.mods.map((mod) => {
		if ( typeof mod?.name !== 'string' || mod.name === '' ) { throw new Error('The manifest contains an unnamed mod.') }
		return {
			fileName : safeDownloadFileName(mod.fileName ?? `${mod.name}.zip`),
			name     : mod.name,
			sources  : Array.isArray(mod.sources) ? mod.sources.filter((source) => ['github', 'itch', 'kingmods', 'manual', 'modhub'].includes(source?.type)) : [],
			version  : typeof mod.version === 'string' ? mod.version : null,
		}
	})

	return {
		collection : { name : typeof manifest.collection?.name === 'string' ? manifest.collection.name : 'Shared collection' },
		exportedAt : manifest.exportedAt ?? null,
		gameVersion : manifest.gameVersion ?? null,
		mods,
		schema  : COLLECTION_MANIFEST_SCHEMA,
		version : COLLECTION_MANIFEST_VERSION,
	}
}

const COLLECTION_BACKUP_SCHEMA = 'fsg-mod-assistant.collection-backup'
const COLLECTION_BACKUP_VERSION = 1

function collectionBackupsFolder() {
	return path.join(app.getPath('userData'), 'collection-backups')
}

function collectionBackupFileName(collectionName) {
	const safeName = safeDownloadFolderName(collectionName ?? 'collection')
	const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
	return `${stamp}-${safeName}.json`
}

function collectionBackupSummary(manifest, filePath) {
	return {
		collectionKey  : manifest.collectionKey ?? manifest.collection?.name ?? 'Collection',
		collectionName : manifest.collection?.name ?? 'Collection',
		createdAt      : manifest.createdAt ?? manifest.exportedAt ?? null,
		filePath,
		id             : path.basename(filePath, '.json'),
		modCount       : Array.isArray(manifest.mods) ? manifest.mods.length : 0,
		name           : `${manifest.collection?.name ?? 'Collection'} - ${new Date(manifest.createdAt ?? manifest.exportedAt ?? Date.now()).toLocaleString()}`,
	}
}

function validateCollectionBackupID(backupID) {
	if ( typeof backupID !== 'string' || backupID === '' || backupID.includes('..') || /[/\\]/u.test(backupID) ) {
		throw new Error('No valid collection backup was selected.')
	}
	return backupID
}

function validateCollectionBackupManifest(manifest) {
	if ( manifest?.schema !== COLLECTION_BACKUP_SCHEMA || manifest?.version !== COLLECTION_BACKUP_VERSION ) {
		throw new Error('This is not a supported collection backup manifest.')
	}
	if ( typeof manifest.collectionKey !== 'string' || manifest.collectionKey === '' ) {
		throw new Error('The backup manifest does not identify a collection.')
	}

	return {
		...manifest,
		collection : { name : typeof manifest.collection?.name === 'string' ? manifest.collection.name : 'Collection' },
		mods       : validateCollectionManifest({
			collection : manifest.collection,
			mods       : manifest.mods,
			schema     : COLLECTION_MANIFEST_SCHEMA,
			version    : COLLECTION_MANIFEST_VERSION,
		}).mods,
	}
}

async function readCollectionBackupManifest(backupID) {
	const safeBackupID = validateCollectionBackupID(backupID)
	const filePath = path.join(collectionBackupsFolder(), `${safeBackupID}.json`)
	const rawText = await fsPromise.readFile(filePath)
	return {
		filePath,
		manifest : validateCollectionBackupManifest(JSON.parse(rawText)),
	}
}

async function listCollectionBackups() {
	const backupFolder = collectionBackupsFolder()
	await fsPromise.mkdir(backupFolder, { recursive : true })
	const files = await fsPromise.readdir(backupFolder, { withFileTypes : true })
	const backups = []

	for ( const file of files ) {
		if ( !file.isFile() || !file.name.toLowerCase().endsWith('.json') ) { continue }
		const filePath = path.join(backupFolder, file.name)
		try {
			// eslint-disable-next-line no-await-in-loop
			const rawManifest = await fsPromise.readFile(filePath)
			const manifest = validateCollectionBackupManifest(JSON.parse(rawManifest))
			backups.push(collectionBackupSummary(manifest, filePath))
		} catch (err) {
			serveIPC.log.warning(`Skipping unreadable collection backup ${file.name}: ${err.message}`)
		}
	}

	return backups.toSorted((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))
}

async function previewOldCollectionBackups({ keepPerCollection = 3 } = {}) {
	const requestedKeep = Number(keepPerCollection)
	const keepCount = Number.isInteger(requestedKeep) ? Math.max(1, Math.min(20, requestedKeep)) : 3
	const backups = await listCollectionBackups()
	const groupedBackups = new Map()

	for ( const backup of backups ) {
		const collectionKey = backup.collectionKey ?? backup.collectionName ?? 'Collection'
		if ( !groupedBackups.has(collectionKey) ) { groupedBackups.set(collectionKey, []) }
		groupedBackups.get(collectionKey).push(backup)
	}

	const candidates = []
	for ( const group of groupedBackups.values() ) {
		const sortedGroup = group.toSorted((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))
		for ( const [index, backup] of sortedGroup.entries() ) {
			candidates.push({
				...backup,
				recommendedKeep : index < keepCount,
				recommendation   : index < keepCount
					? `Recommended keep: newest ${keepCount} for this collection.`
					: `Older than the newest ${keepCount} for this collection.`,
			})
		}
	}

	let totalBytes = 0
	let olderBytes = 0
	const enrichedCandidates = []
	for ( const backup of candidates ) {
		let size = 0
		try {
			// eslint-disable-next-line no-await-in-loop
			size = (await fsPromise.stat(backup.filePath)).size
		} catch {
			size = 0
		}
		totalBytes += size
		if ( backup.recommendedKeep !== true ) { olderBytes += size }
		enrichedCandidates.push({ ...backup, size })
	}

	return {
		candidates : enrichedCandidates,
		count      : enrichedCandidates.length,
		keepPerCollection : keepCount,
		ok         : true,
		olderBytes,
		totalBytes,
	}
}

async function deleteOldCollectionBackups({ ids } = {}) {
	if ( !Array.isArray(ids) || ids.length === 0 ) {
		throw new Error('No backup manifests were selected for deletion.')
	}

	const backups = new Map((await listCollectionBackups()).map((backup) => [backup.id, backup]))
	const deletedIDs = []

	for ( const id of ids ) {
		validateCollectionBackupID(id)
		const backup = backups.get(id)
		if ( typeof backup === 'undefined' ) { continue }
		// eslint-disable-next-line no-await-in-loop
		await fsPromise.unlink(backup.filePath)
		deletedIDs.push(id)
	}

	return {
		deleted : deletedIDs.length,
		deletedIDs,
		ok      : true,
	}
}

async function createCollectionBackup(collectionKey) {
	const collections = await getVaultCollections()
	const collection = collections.find((entry) => entry.key === collectionKey)
	if ( typeof collection === 'undefined' ) { throw new Error('Choose a monitored collection to back up.') }

	const manifest = createCollectionManifest(collectionKey)
	const backupManifest = {
		...manifest,
		collectionKey,
		collectionPath : collection.path,
		createdAt      : new Date().toISOString(),
		schema         : COLLECTION_BACKUP_SCHEMA,
		version        : COLLECTION_BACKUP_VERSION,
	}

	const backupFolder = collectionBackupsFolder()
	await fsPromise.mkdir(backupFolder, { recursive : true })
	const filePath = path.join(backupFolder, collectionBackupFileName(collection.name))
	await fsPromise.writeFile(filePath, JSON.stringify(backupManifest, null, '\t'), 'utf8')

	return { ok : true, backup : collectionBackupSummary(backupManifest, filePath) }
}

function collectionManifestModKey(mod) {
	const fileName = typeof mod?.fileName === 'string' ? mod.fileName.trim().toLocaleLowerCase() : ''
	if ( fileName !== '' ) { return fileName }
	return (mod?.name ?? '').trim().toLocaleLowerCase()
}

function dedupeCollectionManifestMods(mods) {
	const uniqueMods = new Map()

	for ( const mod of Array.isArray(mods) ? mods : [] ) {
		const key = collectionManifestModKey(mod)
		if ( key === '' ) { continue }

		const existing = uniqueMods.get(key)
		if ( typeof existing === 'undefined' ) {
			uniqueMods.set(key, mod)
			continue
		}

		uniqueMods.set(key, {
			...existing,
			...mod,
			fileName : existing.fileName ?? mod.fileName,
			name     : existing.name ?? mod.name,
			version  : existing.version ?? mod.version,
		})
	}

	return [...uniqueMods.values()]
}

function collectionBackupCompareMods(backupMods, currentMods) {
	const uniqueBackupMods = dedupeCollectionManifestMods(backupMods)
	const uniqueCurrentMods = dedupeCollectionManifestMods(currentMods)
	const currentMap = new Map(uniqueCurrentMods.map((mod) => [collectionManifestModKey(mod), mod]))
	const backupMap = new Map(uniqueBackupMods.map((mod) => [collectionManifestModKey(mod), mod]))
	const missing = []
	const changed = []
	const unchanged = []

	for ( const backupMod of uniqueBackupMods ) {
		const currentMod = currentMap.get(collectionManifestModKey(backupMod))
		if ( typeof currentMod === 'undefined' ) {
			missing.push(backupMod)
		} else if ( (backupMod.version ?? null) !== (currentMod.version ?? null) || backupMod.fileName !== currentMod.fileName ) {
			changed.push({ backup : backupMod, current : currentMod })
		} else {
			unchanged.push(backupMod)
		}
	}

	const added = uniqueCurrentMods.filter((mod) => !backupMap.has(collectionManifestModKey(mod)))
	return {
		added,
		changed,
		duplicatesRemoved : {
			backup  : (Array.isArray(backupMods) ? backupMods.length : 0) - uniqueBackupMods.length,
			current : (Array.isArray(currentMods) ? currentMods.length : 0) - uniqueCurrentMods.length,
		},
		missing,
		unchanged,
	}
}

async function compareCollectionBackup({ backupID, collectionKey } = {}) {
	const { manifest } = await readCollectionBackupManifest(backupID)
	const targetCollectionKey = collectionKey || manifest.collectionKey
	const currentManifest = createCollectionManifest(targetCollectionKey)
	const comparison = collectionBackupCompareMods(manifest.mods, currentManifest.mods)

	return {
		backup : collectionBackupSummary(manifest, path.join(collectionBackupsFolder(), `${backupID}.json`)),
		counts : {
			added     : comparison.added.length,
			changed   : comparison.changed.length,
			duplicatesRemoved : comparison.duplicatesRemoved,
			missing   : comparison.missing.length,
			unchanged : comparison.unchanged.length,
		},
		ok : true,
		targetCollection : currentManifest.collection,
		...comparison,
	}
}

function findVaultRecordForBackupMod(mod) {
	const records = Object.values(getStoredModLibraryRecords())
		.filter((record) => typeof record?.filePath === 'string' && fs.existsSync(record.filePath))
		.filter((record) => {
			const names = Array.isArray(record.modNames) ? record.modNames : []
			return names.includes(mod.name) || record.fileName === mod.fileName
		})
		.toSorted((left, right) => {
			const leftVersion = Array.isArray(left.versions) && typeof mod.version === 'string' && left.versions.includes(mod.version)
			const rightVersion = Array.isArray(right.versions) && typeof mod.version === 'string' && right.versions.includes(mod.version)
			if ( leftVersion !== rightVersion ) { return leftVersion ? -1 : 1 }
			return String(right.updatedAt ?? right.createdAt ?? '').localeCompare(String(left.updatedAt ?? left.createdAt ?? ''))
		})

	return records[0] ?? null
}

// eslint-disable-next-line complexity
async function restoreCollectionBackup({ backupID, collectionKey } = {}) {
	const { manifest } = await readCollectionBackupManifest(backupID)
	const targetCollectionKey = collectionKey || manifest.collectionKey
	const collections = await getVaultCollections()
	const collection = collections.find((entry) => entry.key === targetCollectionKey)
	if ( typeof collection === 'undefined' ) { throw new Error('The restore target collection is no longer monitored.') }

	await fsPromise.mkdir(collection.path, { recursive : true })
	const results = []
	const restoreMods = dedupeCollectionManifestMods(manifest.mods)

	for ( const mod of restoreMods ) {
		const record = findVaultRecordForBackupMod(mod)
		if ( record === null ) {
			results.push({ fileName : mod.fileName, modName : mod.name, ok : false, error : 'No matching Vault ZIP was found.' })
			continue
		}

		try {
			const fileName = safeDownloadFileName(mod.fileName ?? record.fileName ?? `${mod.name}.zip`)
			const targetPath = path.join(collection.path, fileName)
			const targetExists = fs.existsSync(targetPath)
			const existingMod = getCollectionModRecord(targetCollectionKey, path.basename(fileName, path.extname(fileName)))
			const sourceIntegrity = validateModZipIntegrity(record.filePath, { expectedVersion : mod.version ?? undefined, label : 'Backup restore Vault ZIP' })
			const backupResult = targetExists ?
				// eslint-disable-next-line no-await-in-loop
				await backupModToLibrary(targetPath, {
					collectionName : collection.name,
					fileName,
					modName    : mod.name,
					source     : 'Collection backup restore',
					sourceURL  : record.sourceURL ?? null,
					version    : existingMod?.modDesc?.version ?? null,
				}) :
				{
					backupHash : null,
					backupPath : null,
					didBackup  : false,
				}

			// eslint-disable-next-line no-await-in-loop
			await fsPromise.copyFile(record.filePath, targetPath)
			const copiedIntegrity = validateModZipIntegrity(targetPath, { expectedVersion : sourceIntegrity.version, label : 'Restored collection ZIP' })

			addCollectionHistoryEntry({
				action             : 'collection_backup_restored',
				backupHash         : backupResult.backupHash,
				backupPath         : backupResult.backupPath,
				collectionName     : collection.name,
				currentHash        : record.hash ?? null,
				currentLibraryPath : record.filePath,
				currentVersion     : copiedIntegrity.version ?? mod.version ?? null,
				fileName,
				integrityChecked   : true,
				integrityVersion   : copiedIntegrity.version,
				modName            : mod.name,
				previousVersion    : existingMod?.modDesc?.version ?? null,
				replacedExisting   : targetExists,
				source             : 'Collection backup',
				sourceURL          : record.sourceURL ?? null,
				targetPath,
			})

			results.push({
				fileName,
				modName : mod.name,
				ok : true,
				replacedExisting : targetExists,
				version : copiedIntegrity.version ?? mod.version ?? null,
			})
		} catch (err) {
			results.push({ fileName : mod.fileName, modName : mod.name, ok : false, error : err.message })
		}
	}

	funcLib.general.toggleFolderDirty()
	await processModFoldersAndWait()
	invalidateModLibrarySummary()

	return {
		failed   : results.filter((result) => result.ok === false).length,
		ok       : true,
		restored : results.filter((result) => result.ok === true).length,
		results,
	}
}

function collectionHistoryMatchesCollection(entry, collection) {
	return entry?.collectionName === collection.name || entry?.collectionName === collection.key
}

function collectionHistoryEntryID(entry, index) {
	return `${entry.timestamp ?? 'unknown'}|${entry.action ?? 'unknown'}|${entry.targetPath ?? ''}|${index}`
}

function pathIsInsideFolder(filePath, folderPath) {
	const resolvedFile = path.resolve(filePath)
	const resolvedFolder = path.resolve(folderPath)
	return resolvedFile === resolvedFolder || resolvedFile.startsWith(`${resolvedFolder}${path.sep}`)
}

function recentCollectionActionIsRelevant(entry) {
	return new Set([
		'collection_backup_restored',
		'collection_mod_disabled',
		'manifest_installed',
		'update_applied',
		'update_rolled_back',
		'vault_copied',
	]).has(entry?.action)
}

async function listRecentCollectionChanges({ collectionKey, limit = 40 } = {}) {
	if ( typeof collectionKey !== 'string' || collectionKey === '' ) { throw new Error('Choose a collection first.') }

	const collections = await getVaultCollections()
	const collection = collections.find((entry) => entry.key === collectionKey)
	if ( typeof collection === 'undefined' ) { throw new Error('The selected collection is no longer available.') }

	const historyEntries = serveIPC.storeHistory.get('entries', [])
	const collectionRoot = path.resolve(collection.path)
	const maxEntries = Math.max(1, Math.min(Number(limit) || 40, 200))

	const entries = historyEntries
		.map((entry, index) => ({ entry, index }))
		.filter(({ entry }) => collectionHistoryMatchesCollection(entry, collection))
		.filter(({ entry }) => recentCollectionActionIsRelevant(entry))
		.filter(({ entry }) => typeof entry.targetPath === 'string' && entry.targetPath !== '')
		.map(({ entry, index }) => {
			const targetPath = path.resolve(entry.targetPath)
			const insideCollection = pathIsInsideFolder(targetPath, collectionRoot)
			const exists = insideCollection && fs.existsSync(targetPath)
			const disabled = path.basename(path.dirname(targetPath)).toLowerCase() === '_disabled'
			const fileName = entry.fileName ?? path.basename(targetPath)

			return {
				action          : entry.action,
				canDisable      : insideCollection && exists && !disabled && path.extname(targetPath).toLowerCase() === '.zip',
				collectionName  : collection.name,
				currentVersion  : entry.currentVersion,
				exists,
				fileName,
				id              : collectionHistoryEntryID(entry, index),
				modName         : entry.modName ?? path.basename(fileName, path.extname(fileName)),
				previousVersion : entry.previousVersion,
				source          : entry.source,
				sourceURL       : entry.sourceURL,
				targetPath,
				timestamp       : entry.timestamp,
			}
		})
		.toSorted((left, right) => String(right.timestamp ?? '').localeCompare(String(left.timestamp ?? '')))
		.slice(0, maxEntries)

	return { collectionName : collection.name, entries, ok : true }
}

function disabledCollectionZipPath(collectionPath, fileName) {
	const disabledFolder = path.join(collectionPath, '_disabled')
	const safeName = safeDownloadFileName(fileName)
	const firstCandidate = path.join(disabledFolder, safeName)
	if ( !fs.existsSync(firstCandidate) ) { return firstCandidate }

	const parsed = path.parse(safeName)
	const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
	return path.join(disabledFolder, `${parsed.name}-${stamp}${parsed.ext || '.zip'}`)
}

function restoredCollectionZipPath(collectionPath, fileName) {
	const safeName = safeDownloadFileName(fileName)
	const firstCandidate = path.join(collectionPath, safeName)
	if ( !fs.existsSync(firstCandidate) ) { return firstCandidate }

	const parsed = path.parse(safeName)
	const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
	return path.join(collectionPath, `${parsed.name}-restored-${stamp}${parsed.ext || '.zip'}`)
}

async function collectionByKey(collectionKey) {
	if ( typeof collectionKey !== 'string' || collectionKey === '' ) { throw new Error('Choose a collection first.') }
	const collections = await getVaultCollections()
	const collection = collections.find((entry) => entry.key === collectionKey)
	if ( typeof collection === 'undefined' ) { throw new Error('The selected collection is no longer available.') }
	return collection
}

function disableCollectionModRecord(collection) {
	const collectionRoot = path.resolve(collection.path)
	// eslint-disable-next-line complexity
	return async (modRecord) => {
		const fileName = safeDownloadFileName(path.basename(modRecord?.fileDetail?.fullPath ?? ''))
		const modName = modRecord?.fileDetail?.shortName ?? path.basename(fileName, path.extname(fileName))
		const sourcePath = path.resolve(modRecord?.fileDetail?.fullPath ?? '')

		try {
			if ( modRecord?.fileDetail?.isFolder === true ) { throw new Error('Folder mods cannot be disabled this way.') }
			if ( path.extname(sourcePath).toLowerCase() !== '.zip' ) { throw new Error('Selected file is not a ZIP mod.') }
			if ( !pathIsInsideFolder(sourcePath, collectionRoot) ) { throw new Error('Selected ZIP is outside the collection folder.') }
			if ( path.basename(path.dirname(sourcePath)).toLowerCase() === '_disabled' ) { throw new Error('Selected ZIP is already disabled.') }
			if ( !fs.existsSync(sourcePath) ) { throw new Error('Selected ZIP is no longer in the collection folder.') }

			await fsPromise.mkdir(path.join(collection.path, '_disabled'), { recursive : true })
			const targetPath = disabledCollectionZipPath(collection.path, fileName)
			await fsPromise.rename(sourcePath, targetPath)
			addCollectionHistoryEntry({
				action         : 'collection_mod_disabled',
				collectionName : collection.name,
				currentVersion : modRecord?.modDesc?.version ?? null,
				fileName,
				modName,
				source         : 'Main collection list',
				sourceURL      : serveIPC.storeSites.get(modName, null),
				stagedPath     : sourcePath,
				targetPath,
			})

			return {
				collectionKey : collection.key,
				fileName,
				modName,
				modUUID       : modRecord.uuid,
				ok            : true,
				sourcePath,
				targetPath,
			}
		} catch (err) {
			return { error : err.message, fileName, modName, ok : false, sourcePath, targetPath : sourcePath }
		}
	}
}

function disabledModRecordByFileName(collectionKey, fileName) {
	const collection = serveIPC.modCollect.getModCollection(collectionKey)
	if ( typeof collection?.mods !== 'object' ) { return null }
	const fileNameLower = fileName.toLocaleLowerCase()
	return Object.values(collection.mods).find((modRecord) => (
		modRecord?.fileDetail?.isDisabled === true &&
		path.basename(modRecord.fileDetail.fullPath).toLocaleLowerCase() === fileNameLower
	)) ?? null
}

function refreshClientAfterFastFileChanges(results, disabled) {
	const changed = results.filter((result) => result.ok && typeof result.collectionKey === 'string' && typeof result.modUUID === 'string')
	if ( changed.length === 0 ) { return false }

	for ( const result of changed ) {
		if ( !serveIPC.modCollect.setModDisabledState(result.collectionKey, result.modUUID, disabled, result.targetPath) ) {
			return false
		}
	}

	invalidateModLibrarySummary()
	refreshClientModList(false)
	return true
}

function gameLogIssueSeverity(line) {
	if ( /lua call stack|error:|error \(|\berror\b|exception|failed|could not|can't|cannot/iu.test(line) ) { return 'danger' }
	if ( /warning:|warning \(|conflict|duplicate|missing|requires|invalid|unsupported|not found/iu.test(line) ) { return 'warning' }
	return null
}

function gameLogNormalizeNeedle(value) {
	return String(value ?? '')
		.toLowerCase()
		.replace(/\\/gu, '/')
		.replace(/\.zip\b/gu, '')
		.trim()
}

function gameLogModNeedles(modRecord) {
	const shortName = modRecord?.fileDetail?.shortName ?? ''
	const fileName = path.basename(modRecord?.fileDetail?.fullPath ?? '')
	return [...new Set([
		gameLogNormalizeNeedle(shortName),
		gameLogNormalizeNeedle(fileName),
		gameLogNormalizeNeedle(path.basename(fileName, path.extname(fileName))),
	].filter((value) => value.length >= 4))]
}

function gameLogLineMatchesMod(normalizedLine, modEntry) {
	return modEntry.needles.some((needle) => normalizedLine.includes(needle))
}

function gameLogCandidateEntry(candidates, modEntry) {
	if ( !candidates.has(modEntry.modID) ) {
		candidates.set(modEntry.modID, {
			fileName   : modEntry.fileName,
			lines      : [],
			modID      : modEntry.modID,
			modName    : modEntry.modName,
			score      : 0,
			severity   : 'warning',
		})
	}
	return candidates.get(modEntry.modID)
}

function gameLogAddCandidate(candidates, modEntry, lineNumber, line, severity, confidence) {
	const candidate = gameLogCandidateEntry(candidates, modEntry)
	const confidenceScore = confidence === 'direct' ? 4 : 1
	const severityScore = severity === 'danger' ? 3 : 1
	candidate.score += confidenceScore + severityScore
	if ( severity === 'danger' ) { candidate.severity = 'danger' }
	if ( candidate.lines.length < 5 ) {
		candidate.lines.push({
			confidence,
			line       : line.trim().slice(0, 300),
			lineNumber,
			severity,
		})
	}
}

function gameLogLoadedModEntry(line, modEntries) {
	const normalizedLine = gameLogNormalizeNeedle(line)
	if ( !/available mod:|load mod:|loading mod/iu.test(line) ) { return null }
	return modEntries.find((modEntry) => gameLogLineMatchesMod(normalizedLine, modEntry)) ?? null
}

function gameLogCollectionModEntries(collectionKey) {
	const collection = serveIPC.modCollect.getModCollection(collectionKey)
	if ( typeof collection?.mods !== 'object' ) { return [] }
	return Object.values(collection.mods)
		.filter((modRecord) => {
			const fileDetail = modRecord?.fileDetail ?? {}
			if ( fileDetail.isFolder === true || fileDetail.isSaveGame === true ) { return false }
			return typeof fileDetail.fullPath === 'string' && fileDetail.fullPath.toLowerCase().endsWith('.zip')
		})
		.map((modRecord) => ({
			fileName : path.basename(modRecord.fileDetail.fullPath),
			modID   : modRecord.colUUID,
			modName : modRecord.fileDetail.shortName,
			needles : gameLogModNeedles(modRecord),
		}))
		.filter((entry) => entry.needles.length !== 0)
}

async function scanGameLogCollectionIssues({ collectionKey } = {}) {
	const collection = await collectionByKey(collectionKey)
	const logPath = funcLib.prefs.gameLogFile()
	if ( logPath === null || !fs.existsSync(logPath) ) {
		return {
			candidates    : [],
			collectionName : collection.name,
			logPath,
			ok            : false,
			status        : 'The active game log could not be found.',
		}
	}

	const logText = await funcLib.gameSet.streamGameLog()
	const modEntries = gameLogCollectionModEntries(collection.key)
	const candidates = new Map()
	const lines = String(logText ?? '').split(/\r?\n/u)
	let lastLoadedMod = null
	let lastLoadedLine = 0

	for ( const [index, line] of lines.entries() ) {
		const loadedMod = gameLogLoadedModEntry(line, modEntries)
		if ( loadedMod !== null ) {
			lastLoadedMod = loadedMod
			lastLoadedLine = index + 1
		}

		const severity = gameLogIssueSeverity(line)
		if ( severity === null ) { continue }

		const normalizedLine = gameLogNormalizeNeedle(line)
		const directMatches = modEntries.filter((modEntry) => gameLogLineMatchesMod(normalizedLine, modEntry))
		for ( const modEntry of directMatches ) {
			gameLogAddCandidate(candidates, modEntry, index + 1, line, severity, 'direct')
		}

		if ( directMatches.length === 0 && lastLoadedMod !== null && index + 1 - lastLoadedLine <= 20 ) {
			gameLogAddCandidate(candidates, lastLoadedMod, index + 1, line, severity, 'nearby')
		}
	}

	const sortedCandidates = [...candidates.values()]
		.toSorted((left, right) => right.score - left.score || left.modName.localeCompare(right.modName))

	return {
		candidates : sortedCandidates,
		collectionName : collection.name,
		logPath,
		ok     : true,
		status : sortedCandidates.length === 0 ?
			'No loaded collection mods were matched to warning, error, or Lua lines in the active game log.' :
			`Matched ${sortedCandidates.length} loaded collection mod(s) to warning, error, or Lua lines.`,
	}
}

function fileBatchProgress(event) {
	return (progress) => {
		if ( event.sender.isDestroyed() ) { return }
		event.sender.send('files:batchStatus', progress)
	}
}

// eslint-disable-next-line complexity
async function disableSelectedCollectionMods({ modIDs = [], operationId = null } = {}, progressCallback = null) {
	if ( !Array.isArray(modIDs) || modIDs.length === 0 ) { throw new Error('No mods were selected.') }

	const recordsByCollection = new Map()
	for ( const modID of modIDs ) {
		const [collectionKey] = String(modID).split('--')
		if ( typeof collectionKey !== 'string' || collectionKey === '' ) { continue }
		if ( !recordsByCollection.has(collectionKey) ) { recordsByCollection.set(collectionKey, []) }
		const modRecord = serveIPC.modCollect.modColUUIDToRecord(modID)
		if ( modRecord !== null ) { recordsByCollection.get(collectionKey).push(modRecord) }
	}

	const results = []
	let processed = 0
	const total = [...recordsByCollection.values()].reduce((sum, records) => sum + records.length, 0)
	progressCallback?.({ current : 0, operation : 'disable', operationId, total })
	for ( const [collectionKey, records] of recordsByCollection ) {
		// eslint-disable-next-line no-await-in-loop
		const collection = await collectionByKey(collectionKey)
		const disableRecord = disableCollectionModRecord(collection)
		for ( const modRecord of records ) {
			// eslint-disable-next-line no-await-in-loop
			const result = await disableRecord(modRecord)
			results.push(result)
			processed++
			progressCallback?.({
				current : processed,
				fileName : path.basename(modRecord?.fileDetail?.fullPath ?? ''),
				modName : modRecord?.fileDetail?.shortName ?? null,
				ok : result.ok === true,
				operation : 'disable',
				operationId,
				total,
			})
		}
	}

	if ( results.some((result) => result.ok) ) {
		const didFastRefresh = refreshClientAfterFastFileChanges(results, true)
		if ( !didFastRefresh ) {
			funcLib.general.toggleFolderDirty()
			await processModFoldersAndWait()
			invalidateModLibrarySummary()
		}
	}

	return {
		disabled : results.filter((result) => result.ok).length,
		failed   : results.filter((result) => !result.ok).length,
		ok       : true,
		results,
	}
}

async function listDisabledCollectionMods({ collectionKey } = {}) {
	const collection = await collectionByKey(collectionKey)
	const disabledFolder = path.join(collection.path, '_disabled')
	if ( !fs.existsSync(disabledFolder) ) {
		return { collectionName : collection.name, entries : [], ok : true }
	}

	const entries = (await fsPromise.readdir(disabledFolder, { withFileTypes : true }))
		.filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === '.zip')
		.map((entry) => {
			const fullPath = path.join(disabledFolder, entry.name)
			const stats = fs.statSync(fullPath)
			return {
				fileName  : entry.name,
				fullPath,
				modName   : path.basename(entry.name, path.extname(entry.name)),
				modified  : stats.mtime.toISOString(),
				size      : stats.size,
			}
		})
		.toSorted((left, right) => left.fileName.localeCompare(right.fileName))

	return { collectionName : collection.name, entries, ok : true }
}

async function restoreDisabledCollectionMods({ collectionKey, fileNames = [], operationId = null } = {}, progressCallback = null) {
	if ( !Array.isArray(fileNames) || fileNames.length === 0 ) { throw new Error('No disabled mods were selected.') }
	const collection = await collectionByKey(collectionKey)
	const collectionRoot = path.resolve(collection.path)
	const disabledFolder = path.join(collection.path, '_disabled')
	const disabledRoot = path.resolve(disabledFolder)

	const results = []
	let processed = 0
	progressCallback?.({ current : 0, operation : 'enable', operationId, total : fileNames.length })
	for ( const rawFileName of fileNames ) {
		const fileName = safeDownloadFileName(rawFileName)
		const sourcePath = path.resolve(path.join(disabledFolder, fileName))
		const modName = path.basename(fileName, path.extname(fileName))
		const modRecord = disabledModRecordByFileName(collectionKey, fileName)
		try {
			if ( path.extname(sourcePath).toLowerCase() !== '.zip' ) { throw new Error('Selected file is not a ZIP mod.') }
			if ( !pathIsInsideFolder(sourcePath, disabledRoot) ) { throw new Error('Selected ZIP is outside the disabled folder.') }
			if ( !fs.existsSync(sourcePath) ) { throw new Error('Selected disabled ZIP no longer exists.') }
			const targetPath = restoredCollectionZipPath(collection.path, fileName)
			if ( !pathIsInsideFolder(targetPath, collectionRoot) ) { throw new Error('Restore target is outside the collection folder.') }
			// eslint-disable-next-line no-await-in-loop
			await fsPromise.rename(sourcePath, targetPath)
			addCollectionHistoryEntry({
				action         : 'collection_mod_restored',
				collectionName : collection.name,
				fileName,
				modName,
				source         : 'Disabled mods',
				stagedPath     : sourcePath,
				targetPath,
			})
			results.push({
				collectionKey,
				fileName,
				modName,
				modUUID : modRecord?.uuid ?? null,
				ok      : true,
				sourcePath,
				targetPath,
			})
		} catch (err) {
			results.push({ error : err.message, fileName, modName, ok : false, sourcePath, targetPath : sourcePath })
		}
		processed++
		progressCallback?.({
			current : processed,
			fileName,
			modName,
			ok : results.at(-1)?.ok === true,
			operation : 'enable',
			operationId,
			total : fileNames.length,
		})
	}

	if ( results.some((result) => result.ok) ) {
		const didFastRefresh = refreshClientAfterFastFileChanges(results, false)
		if ( !didFastRefresh ) {
			funcLib.general.toggleFolderDirty()
			await processModFoldersAndWait()
			invalidateModLibrarySummary()
		}
	}

	return {
		failed   : results.filter((result) => !result.ok).length,
		ok       : true,
		restored : results.filter((result) => result.ok).length,
		results,
	}
}

// eslint-disable-next-line complexity
async function disableRecentCollectionMods({ collectionKey, items = [] } = {}) {
	if ( typeof collectionKey !== 'string' || collectionKey === '' ) { throw new Error('Choose a collection first.') }
	if ( !Array.isArray(items) || items.length === 0 ) { throw new Error('No recent mods were selected.') }

	const collections = await getVaultCollections()
	const collection = collections.find((entry) => entry.key === collectionKey)
	if ( typeof collection === 'undefined' ) { throw new Error('The selected collection is no longer available.') }

	const collectionRoot = path.resolve(collection.path)
	const disabledFolder = path.join(collection.path, '_disabled')
	await fsPromise.mkdir(disabledFolder, { recursive : true })

	const results = []
	for ( const item of items ) {
		const sourcePath = path.resolve(item?.targetPath ?? '')
		const fileName = safeDownloadFileName(item?.fileName ?? path.basename(sourcePath))
		const modName = item?.modName ?? path.basename(fileName, path.extname(fileName))

		try {
			if ( !pathIsInsideFolder(sourcePath, collectionRoot) ) { throw new Error('Selected ZIP is outside the collection folder.') }
			if ( path.extname(sourcePath).toLowerCase() !== '.zip' ) { throw new Error('Selected file is not a ZIP mod.') }
			if ( path.basename(path.dirname(sourcePath)).toLowerCase() === '_disabled' ) { throw new Error('Selected ZIP is already disabled.') }
			if ( !fs.existsSync(sourcePath) ) { throw new Error('Selected ZIP is no longer in the collection folder.') }

			const targetPath = disabledCollectionZipPath(collection.path, fileName)
			// eslint-disable-next-line no-await-in-loop
			await fsPromise.rename(sourcePath, targetPath)
			addCollectionHistoryEntry({
				action          : 'collection_mod_disabled',
				collectionName  : collection.name,
				currentVersion  : item?.currentVersion ?? null,
				fileName,
				modName,
				previousVersion : item?.previousVersion ?? null,
				source          : 'Collection debugger',
				sourceURL       : item?.sourceURL ?? null,
				stagedPath      : sourcePath,
				targetPath,
			})

			results.push({ fileName, modName, ok : true, targetPath })
		} catch (err) {
			results.push({ error : err.message, fileName, modName, ok : false, targetPath : sourcePath })
		}
	}

	if ( results.some((result) => result.ok) ) {
		funcLib.general.toggleFolderDirty()
		await processModFoldersAndWait()
		invalidateModLibrarySummary()
	}

	return {
		disabled : results.filter((result) => result.ok).length,
		failed   : results.filter((result) => !result.ok).length,
		ok       : true,
		results,
	}
}

function compactCollectionManifestSource(source) {
	if ( source?.type === 'modhub' && Number.isFinite(Number(source.id)) ) { return ['m', Number(source.id)] }
	if ( source?.type === 'github' && typeof source.url === 'string' ) { return ['g', source.url] }
	if ( source?.type === 'itch' && typeof source.url === 'string' ) { return ['i', source.url] }
	if ( source?.type === 'kingmods' && typeof source.url === 'string' ) { return ['k', source.url] }
	if ( source?.type === 'manual' && typeof source.url === 'string' ) { return ['x', source.url] }
	return null
}

function expandCollectionManifestSource(source) {
	if ( !Array.isArray(source) ) { return null }
	const [type, value] = source
	if ( type === 'm' && Number.isFinite(Number(value)) ) {
		return { id : Number(value), type : 'modhub', url : funcLib.general.doModHub(Number(value)) }
	}
	if ( type === 'g' && typeof value === 'string' ) { return { type : 'github', url : value } }
	if ( type === 'i' && typeof value === 'string' ) { return { type : 'itch', url : value } }
	if ( type === 'k' && typeof value === 'string' ) { return { type : 'kingmods', url : value } }
	if ( type === 'x' && typeof value === 'string' ) { return { type : 'manual', url : value } }
	return null
}

function compactCollectionManifestMod(mod) {
	const fileName = mod.fileName === `${mod.name}.zip` ? null : mod.fileName
	const sources = (Array.isArray(mod.sources) ? mod.sources : [])
		.map((source) => compactCollectionManifestSource(source))
		.filter((source) => source !== null)
	const compact = [mod.name, fileName, mod.version ?? null, sources]
	while ( compact.length > 1 && (compact.at(-1) === null || (Array.isArray(compact.at(-1)) && compact.at(-1).length === 0)) ) {
		compact.pop()
	}
	return compact
}

function expandCompactCollectionManifest(payload) {
	if ( typeof payload !== 'object' || payload === null || !Array.isArray(payload.m) ) {
		throw new Error('This is not a supported FSG Mod Assistant collection manifest.')
	}
	return validateCollectionManifest({
		collection : { name : typeof payload.c === 'string' ? payload.c : 'Shared collection' },
		exportedAt : typeof payload.e === 'string' ? payload.e : null,
		gameVersion : typeof payload.g === 'string' ? payload.g : null,
		mods : payload.m.map((mod) => {
			if ( !Array.isArray(mod) ) { return {} }
			const [name, fileName, version, sources] = mod
			return {
				fileName : typeof fileName === 'string' ? fileName : `${name}.zip`,
				name,
				sources : (Array.isArray(sources) ? sources : [])
					.map((source) => expandCollectionManifestSource(source))
					.filter((source) => source !== null),
				version : typeof version === 'string' ? version : null,
			}
		}),
		schema  : COLLECTION_MANIFEST_SCHEMA,
		version : COLLECTION_MANIFEST_VERSION,
	})
}

function compactCollectionManifest(manifest) {
	return {
		c : manifest.collection?.name ?? 'Shared collection',
		e : manifest.exportedAt ?? null,
		g : manifest.gameVersion ?? null,
		m : manifest.mods.map((mod) => compactCollectionManifestMod(mod)),
	}
}

function collectionManifestShareCode(manifest) {
	const compressed = zlib.brotliCompressSync(Buffer.from(JSON.stringify(compactCollectionManifest(manifest))), {
		params : { [zlib.constants.BROTLI_PARAM_QUALITY] : 11 },
	})
	return `${COLLECTION_SHARE_PREFIX_V2}${compressed.toString('base64url')}`
}

function parseCollectionManifestText(rawText) {
	if ( typeof rawText !== 'string' || rawText.trim() === '' ) { throw new Error('No collection manifest was supplied.') }
	const cleanText = rawText.trim()
	if ( cleanText.startsWith(COLLECTION_SHARE_PREFIX_V2) ) {
		const encoded = cleanText.slice(COLLECTION_SHARE_PREFIX_V2.length)
		try {
			return expandCompactCollectionManifest(JSON.parse(zlib.brotliDecompressSync(Buffer.from(encoded, 'base64url')).toString('utf8')))
		} catch {
			throw new Error('The copied collection link is damaged or incomplete.')
		}
	}
	if ( cleanText.startsWith(COLLECTION_SHARE_PREFIX) ) {
		const encoded = cleanText.slice(COLLECTION_SHARE_PREFIX.length)
		try {
			return validateCollectionManifest(JSON.parse(zlib.gunzipSync(Buffer.from(encoded, 'base64url')).toString('utf8')))
		} catch {
			throw new Error('The copied collection link is damaged or incomplete.')
		}
	}
	try {
		return validateCollectionManifest(JSON.parse(cleanText))
	} catch (err) {
		if ( err.message.includes('FSG Mod Assistant') || err.message.includes('manifest') ) { throw err }
		throw new Error('The selected file is not a readable collection manifest.')
	}
}

function manifestLocalRecords(modName) {
	const records = []
	for ( const collectionKey of serveIPC.modCollect.collections ) {
		const collection = serveIPC.modCollect.getModCollection(collectionKey)
		for ( const modRecord of Object.values(collection?.mods ?? {}) ) {
			if ( modRecord?.fileDetail?.shortName === modName && typeof modRecord?.modDesc?.version === 'string' ) {
				records.push({
					collectionKey,
					collectionName : serveIPC.modCollect.collectionToName?.[collectionKey] ?? collectionKey,
					version        : modRecord.modDesc.version,
				})
			}
		}
	}
	return records
}

function manifestInstallState(localVersions, remoteVersion) {
	if ( localVersions.length === 0 ) { return 'not_installed' }
	if ( typeof remoteVersion !== 'string' || remoteVersion === '' ) { return 'installed_unknown' }
	if ( localVersions.some((version) => compareModVersions(version, remoteVersion) === 0 || version === remoteVersion) ) {
		return 'current'
	}
	if ( localVersions.some((version) => compareModVersions(version, remoteVersion) < 0) ) {
		return 'update_available'
	}
	return 'installed_different'
}

function newestResolvedManifestSource(results) {
	return results.toSorted((left, right) => {
		const compared = compareModVersions(left.version, right.version)
		if ( !Number.isNaN(compared) && compared !== 0 ) { return compared }
		if ( left.hasDownload !== right.hasDownload ) { return left.hasDownload ? 1 : -1 }
		return 0
	}).at(-1) ?? null
}

async function resolveManifestMod(mod) {
	const automaticSources = mod.sources.filter((source) => source.type === 'github' || source.type === 'modhub')
	const manualSource = mod.sources.find((source) => ['itch', 'kingmods', 'manual'].includes(source.type)) ?? null
	const sourceResults = (await Promise.all(automaticSources.map(async (source) => {
		let result
		if ( source.type === 'github' && typeof source.url === 'string' ) {
			result = await cachedRemoteUpdate(`github:v2:${source.url}`, false, () => getGitHubLatestUpdate(source.url))
		} else if ( source.type === 'modhub' && Number.isFinite(Number(source.id)) ) {
			result = await cachedRemoteUpdate(`modhub:${source.id}`, false, () => getModHubLatestUpdate(source.id, false))
		}
		if ( result?.ok ) {
			return {
				...result,
				modHubID : source.type === 'modhub' ? Number(source.id) : null,
				sourceType : source.type,
				sourceURL  : result.url ?? source.url ?? null,
			}
		}
		return null
	}))).filter((result) => result !== null)

	const bestSource = newestResolvedManifestSource(sourceResults)
	if ( bestSource !== null ) {
		const localRecords = manifestLocalRecords(mod.name)
		const localVersions = [...new Set(localRecords.map((record) => record.version))]
		return {
			assetName : bestSource.assetName ?? mod.fileName,
			downloadURL : bestSource.downloadURL ?? null,
			installState : manifestInstallState(localVersions, bestSource.version),
			localRecords,
			localVersions,
			modHubID  : bestSource.modHubID,
			modName   : mod.name,
			remoteVersion : bestSource.version,
			requestedVersion : mod.version,
			sourceType : bestSource.sourceType,
			sourceURL  : bestSource.sourceURL,
			state      : bestSource.hasDownload ? 'downloadable' : 'manual',
		}
	}

	const fallbackSource = manualSource ?? automaticSources[0] ?? null
	const localRecords = manifestLocalRecords(mod.name)
	const localVersions = [...new Set(localRecords.map((record) => record.version))]
	return {
		assetName : mod.fileName,
		downloadURL : null,
		installState : manifestInstallState(localVersions, mod.version),
		localRecords,
		localVersions,
		modHubID  : null,
		modName   : mod.name,
		remoteVersion : null,
		requestedVersion : mod.version,
		sourceType : fallbackSource?.type ?? 'unknown',
		sourceURL  : fallbackSource?.url ?? null,
		state      : fallbackSource === null ? 'missing' : 'manual',
	}
}

async function resolveCollectionManifest(manifest) {
	const resolvedMods = new Array(manifest.mods.length)
	let nextIndex = 0
	const worker = async () => {
		const index = nextIndex++
		if ( index >= manifest.mods.length ) { return }
		resolvedMods[index] = await resolveManifestMod(manifest.mods[index])
		return worker()
	}
	await Promise.all(Array.from({ length : Math.min(6, manifest.mods.length) }, () => worker()))
	return { manifest, mods : resolvedMods, ok : true }
}

async function importCollectionManifestFromFile() {
	const result = await dialog.showOpenDialog(serveIPC.windowLib.win.update, {
		filters : [{ name : 'FSG Collection Manifest', extensions : ['json', 'fsgcollection'] }],
		properties : ['openFile'],
	})
	if ( result.canceled || result.filePaths.length === 0 ) { return { canceled : true, ok : false } }
	return resolveCollectionManifest(parseCollectionManifestText(await fsPromise.readFile(result.filePaths[0], 'utf8')))
}

async function exportCollectionManifest(collectionKey, mode) {
	const manifest = createCollectionManifest(collectionKey)
	if ( mode === 'clipboard' ) {
		const driveStatus = googleDriveStatus()
		if ( driveStatus.linked ) {
			const driveResult = await uploadCollectionManifestToDrive(manifest)
			clipboard.writeText(driveResult.link)
			return {
				count : manifest.mods.length,
				fileID : driveResult.fileID,
				length : driveResult.link.length,
				link : driveResult.link,
				mode,
				ok   : true,
				shareMode : 'drive',
				webViewLink : driveResult.webViewLink,
			}
		}
		const shareCode = collectionManifestShareCode(manifest)
		clipboard.writeText(shareCode)
		return { count : manifest.mods.length, driveState : driveStatus.state, length : shareCode.length, link : shareCode, mode, ok : true, shareMode : 'embedded' }
	}

	const suggestedName = `${safeDownloadFolderName(manifest.collection.name)}.fsgcollection.json`
	const result = await dialog.showSaveDialog(serveIPC.windowLib.win.update, {
		defaultPath : suggestedName,
		filters : [{ name : 'FSG Collection Manifest', extensions : ['json'] }],
	})
	if ( result.canceled || typeof result.filePath !== 'string' ) { return { canceled : true, ok : false } }
	await fsPromise.writeFile(result.filePath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
	return { count : manifest.mods.length, filePath : result.filePath, mode : 'file', ok : true }
}

async function importCollectionManifestFromText(rawText) {
	if ( typeof rawText !== 'string' || rawText.trim() === '' ) {
		throw new Error('Paste a collection manifest link first.')
	}
	try {
		const driveLink = parseDriveCollectionLink(rawText)
		return resolveCollectionManifest(await downloadDriveCollectionManifest(driveLink.fileID))
	} catch (err) {
		if ( err.message.includes('Drive collection link') || err.message.includes('Invalid Google Drive file ID') ) {
			return resolveCollectionManifest(parseCollectionManifestText(rawText))
		}
		throw err
	}
}

async function importCollectionManifestFromClipboard() {
	return importCollectionManifestFromText(clipboard.readText())
}

// MARK: download
ipcMain.on('file:downloadCancel', () => { if ( serveIPC.dlRequest !== null ) { serveIPC.dlRequest.abort() } })
ipcMain.on('file:download',   (_, CKey) => { funcLib.general.importZIP(CKey) })


// MARK: export
ipcMain.on('file:exportCSV', (_, CKey) => { funcLib.general.exportCSV(CKey) })
ipcMain.on('file:exportZIP', (_, mods) => { funcLib.general.exportZIP(mods) })


// MARK: save manage
ipcMain.on('dispatch:savemanage', () => { funcLib.saveManage.refresh() })
ipcMain.on('savemanage:compare', (_, fullPath, collectKey) => {
	serveIPC.windowLib.createNamedWindow('save', { collectKey : collectKey })
	setTimeout(() => { saveCompare_read(fullPath, true) }, 500)
})
ipcMain.on('savemanage:delete',  (_, fullPath) => { funcLib.saveManage.delete(fullPath) })
ipcMain.on('savemanage:export',  (_, fullPath) => { funcLib.saveManage.export(fullPath) })
ipcMain.on('savemanage:restore', (_, fullPath, newSlot) => { funcLib.saveManage.restore(fullPath, newSlot) })
ipcMain.on('savemanage:import',  (_, fullPath, newSlot) => { funcLib.saveManage.doImport(fullPath, newSlot) })
ipcMain.on('savemanage:getImport', () => { funcLib.saveManage.getImport() })


// MARK: save track
ipcMain.on('dispatch:savetrack',   () => { serveIPC.windowLib.createNamedWindow('save_track') })
ipcMain.on('savetrack:folder', () => {
	const options = {
		properties  : ['openDirectory'],
		defaultPath : funcLib.prefs.basePath(),
	}

	dialog.showOpenDialog(serveIPC.windowLib.win.save_track, options).then((result) => {
		if ( !result.canceled ) {
			try {
				new savegameTrack(result.filePaths[0]).getInfo().then((results) => {
					serveIPC.windowLib.sendModList({ saveInfo : results }, 'savetrack:results', 'save_track', false )
				})
			} catch (err) {
				serveIPC.log.danger('save-track', 'Load failed', err)
			}
		}
	}).catch((err) => {
		serveIPC.log.danger('save-track', 'Could not read specified folder', err)
	})
})

// MARK: save compare
ipcMain.on('dispatch:save',       (_, collection) => { serveIPC.windowLib.createNamedWindow('save', { collectKey : collection }) })
ipcMain.on('select:listInMain', (_, selectList) => {
	if ( serveIPC.windowLib.isValid('main') ) {
		serveIPC.windowLib.win.main.focus()
		serveIPC.windowLib.sendToWindow('main', 'select:list', selectList)
	}
})
ipcMain.on('save:folder', () => { saveCompare_open(false) })
ipcMain.on('save:file',    () => { saveCompare_open(true) })
ipcMain.on('save:drop',   (_, type, thisPath) => {
	if ( type !== 'zip' && !fs.statSync(thisPath).isDirectory() ) { return }
	saveCompare_read(thisPath, type !== 'zip')
})
ipcMain.on('save:cacheGameSave', (_, payload) => {
	serveIPC.cacheGameSave = payload
	refreshClientModList()
})

function saveCompare_read(thisPath) {
	try {
		const saveResult = JSON.parse(parseSaveGame(thisPath))
		serveIPC.windowLib.sendModList({ thisSaveGame : saveResult }, 'save:saveInfo', 'save', false )
	} catch (err) {
		serveIPC.log.danger('save-check', 'Load failed', thisPath, err.message)
	}
}
function saveCompare_open(zipMode = false) {
	const options = {
		properties  : [(zipMode) ? 'openFile' : 'openDirectory'],
		defaultPath : funcLib.prefs.basePath(),
		filters      : zipMode ?
			[{ name : 'ZIP Files', extensions : ['zip'] }] :
			null,
	}

	dialog.showOpenDialog(serveIPC.windowLib.win.save, options).then((result) => {
		if ( !result.canceled ) { saveCompare_read(result.filePaths[0], !zipMode) }
	}).catch((err) => {
		serveIPC.log.danger('save-check', 'Could not read specified file/folder', err)
	})
}

// MARK: input bindings
ipcMain.on('dispatch:input',    ()        => { serveIPC.windowLib.createNamedWindow('input') })
ipcMain.on('dispatch:keybind_review', (_, collectKey) => { serveIPC.windowLib.createNamedWindow('keybind_review', { collectKey }) })
ipcMain.handle('input:list',    ()        => funcLib.inputManage.list())
ipcMain.handle('input:load',    (_, s)    => funcLib.inputManage.load(s))
ipcMain.handle('input:delete',  (_, s)    => funcLib.inputManage.delete(s))
ipcMain.handle('input:copy',    (_, s, d) => funcLib.inputManage.copy(s, d))
ipcMain.handle('input:restore', (_, s, v) => funcLib.inputManage.restore(s, v))

function keybindEditContext(collectKey) {
	const collection = serveIPC.modCollect.getModCollection(collectKey)
	if ( !collection ) { throw new Error('Collection not found.') }
	const gameVersion = Number(serveIPC.modCollect.getSafeNote(collectKey, 'version')) || Number(serveIPC.storeSet.get('game_version'))
	const settingsPath = funcLib.prefs.verGet('game_settings', gameVersion)
	const inputPath = settingsPath ? path.join(path.dirname(settingsPath), 'inputBinding.xml') : ''
	if ( !inputPath || !fs.existsSync(inputPath) ) { throw new Error(`No saved inputBinding.xml was found for FS${gameVersion}. Run the game and save key bindings first.`) }
	return { collection, gameVersion, inputPath }
}

function xmlAttribute(tag, name) {
	const match = new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'iu').exec(tag)
	return match?.[2] ?? null
}

function setXMLAttribute(tag, name, value) {
	const escapedValue = String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
	const attrRegex = new RegExp(`(\\b${name}\\s*=\\s*)(["'])(.*?)\\2`, 'iu')
	if ( attrRegex.test(tag) ) { return tag.replace(attrRegex, `$1"${escapedValue}"`) }
	return tag.replace(/\s*\/?>$/u, (close) => ` ${name}="${escapedValue}"${close.trimStart()}`)
}

function findActionBindingBlock(xml, action) {
	for ( const match of xml.matchAll(/<actionbinding\b[^>]*>[\s\S]*?<\/actionbinding\s*>/giu) ) {
		const openingTag = /^<actionbinding\b[^>]*>/iu.exec(match[0])?.[0] ?? ''
		if ( xmlAttribute(openingTag, 'ACTION') === action ) { return { block : match[0], start : match.index } }
	}
	return null
}

function replaceBindingTag(tag, input, modifier) {
	const originalIndex = xmlAttribute(tag, 'index') ?? '1'
	const originalAxis = xmlAttribute(tag, 'axisComponent') ?? '+'
	let updated = setXMLAttribute(tag, 'device', 'KB_MOUSE_DEFAULT')
	updated = setXMLAttribute(updated, 'input', input)
	updated = setXMLAttribute(updated, 'modifier', modifier)
	updated = setXMLAttribute(updated, 'axisComponent', originalAxis)
	return setXMLAttribute(updated, 'index', originalIndex)
}

function replaceExistingActionBinding(xml, actionInfo, bindingIndex, input, modifier) {
	const { block, start } = actionInfo
	const innerStart = /^<actionbinding\b[^>]*>/iu.exec(block)?.[0].length ?? 0
	const closingStart = block.toLocaleLowerCase().lastIndexOf('</actionbinding')
	const inner = block.slice(innerStart, closingStart)
	const bindings = [...inner.matchAll(/<binding\b[^>]*\/?\s*>/giu)]
	if ( bindingIndex !== null && bindingIndex >= bindings.length ) { throw new Error('This binding changed since the report was loaded. Rescan the collection and try again.') }
	if ( bindingIndex !== null ) {
		const target = bindings[bindingIndex]
		const updatedBlock = block.slice(0, innerStart + target.index) + replaceBindingTag(target[0], input, modifier) + block.slice(innerStart + target.index + target[0].length)
		return xml.slice(0, start) + updatedBlock + xml.slice(start + block.length)
	}
	const newline = xml.includes('\r\n') ? '\r\n' : '\n'
	const indentation = /(?:\r?\n)([\t ]*)<binding\b/iu.exec(inner)?.[1] ?? '\t\t'
	const childIndent = /(?:\r?\n)([\t ]*)<actionbinding\b/iu.exec(xml)?.[1] ?? '\t'
	const addedBinding = `${newline}${indentation}<binding device="KB_MOUSE_DEFAULT" input="${input}" axisComponent="+" index="1" modifier="${modifier}"/>${newline}${childIndent}`
	const updatedBlock = block.slice(0, closingStart) + addedBinding + block.slice(closingStart)
	return xml.slice(0, start) + updatedBlock + xml.slice(start + block.length)
}

function appendNewActionBinding(xml, action, input, modifier) {
	const newline = xml.includes('\r\n') ? '\r\n' : '\n'
	const actionIndent = /(?:\r?\n)([\t ]*)<actionbinding\b/iu.exec(xml)?.[1] ?? '\t'
	const bindingIndent = `${actionIndent}\t`
	const newBlock = `${newline}${actionIndent}<actionbinding action="${action}">${newline}${bindingIndent}<binding device="KB_MOUSE_DEFAULT" input="${input}" axisComponent="+" index="1" modifier="${modifier}"/>${newline}${actionIndent}</actionbinding>`
	const rootClose = /<\/inputbinding\s*>/iu
	if ( !rootClose.test(xml) ) { throw new Error('The inputBinding.xml structure was not recognized; no changes were written.') }
	return xml.replace(rootClose, (closingTag) => `${newBlock}${newline}${closingTag}`)
}

function replaceActionBindingXML(xml, action, bindingIndex, input, modifier) {
	const actionInfo = findActionBindingBlock(xml, action)
	return actionInfo === null
		? appendNewActionBinding(xml, action, input, modifier)
		: replaceExistingActionBinding(xml, actionInfo, bindingIndex, input, modifier)
}

async function findKeybindConflicts(inputPath, action, input, modifier, gameVersion) {
	const profile = await new inputBinds(inputPath).getInfo()
	if ( !profile ) { throw new Error('The saved inputBinding.xml could not be read.') }
	const matchingActions = [...new Set((profile.actionbinding ?? [])
		.filter((entry) => {
			const otherAction = String(entry?.$?.ACTION ?? '')
			return otherAction !== '' && otherAction !== action && (entry.binding ?? []).some((binding) =>
				binding?.$?.DEVICE === 'KB_MOUSE_DEFAULT' && binding?.$?.INPUT === input && (binding?.$?.MODIFIER ?? '') === modifier)
		})
		.map((entry) => String(entry.$.ACTION)))]
	return Promise.all(matchingActions.map(async (otherAction) => {
		const localized = await serveIPC.l10n.getText(`$l10n_input_${otherAction}`, gameVersion, true)
		const text = localized?.entry
		const description = typeof text === 'string' && text !== `input_${otherAction.toLocaleLowerCase()}` && !/^~~.*~~$/u.test(text) ? text : null
		return { action : otherAction, description }
	}))
}

function assertCollectionHasActiveKeybind(collectKey, action) {
	const mods = serveIPC.modCollect.getModListFromCollection(collectKey)
	if ( !mods.some((mod) => !mod.fileDetail?.isDisabled && Object.hasOwn(mod.modDesc?.binds ?? {}, action)) ) {
		throw new Error('That action is not declared by an active mod in this collection.')
	}
}

function validateKeybindEditInput(input, modifier) {
	if ( !/^KEY_[A-Za-z0-9_]+$/u.test(input) || (modifier !== '' && !['KEY_lctrl', 'KEY_lshift', 'KEY_lalt'].includes(modifier)) ) {
		throw new Error('The captured keyboard key or modifier is not supported.')
	}
}

function validateKeybindSavePayload(payload) {
	const action = String(payload?.action ?? '')
	const input = String(payload?.input ?? '')
	const modifier = String(payload?.modifier ?? '')
	const bindingIndex = payload?.bindingIndex === null ? null : Number(payload?.bindingIndex)
	validateKeybindEditInput(input, modifier)
	if ( bindingIndex !== null && (!Number.isInteger(bindingIndex) || bindingIndex < 0) ) {
		throw new Error('The key binding details are invalid.')
	}
	return { action, bindingIndex, input, modifier }
}

function keybindConflictConfirmationKey(conflicts) {
	return crypto.createHash('sha256').update(JSON.stringify(conflicts.map((item) => item.action).sort())).digest('hex')
}

async function saveKeybindEdit(payload) {
	if ( serveIPC.isGameRunning ) { throw new Error('Close Farming Simulator before changing its key bindings.') }
	const { gameVersion, inputPath } = keybindEditContext(payload?.collectKey)
	const { action, bindingIndex, input, modifier } = validateKeybindSavePayload(payload)
	assertCollectionHasActiveKeybind(payload.collectKey, action)
	await assertSavedKeybindIsEditable(inputPath, action, bindingIndex)
	const conflicts = await findKeybindConflicts(inputPath, action, input, modifier, gameVersion)
	const confirmationKey = keybindConflictConfirmationKey(conflicts)
	if ( conflicts.length !== 0 && payload?.confirmationKey !== confirmationKey ) { return { requiresConfirmation : true, conflicts, confirmationKey } }
	const original = await fsPromise.readFile(inputPath, 'utf8')
	const updated = replaceActionBindingXML(original, action, bindingIndex, input, modifier)
	const parsed = await new inputBinds(inputPath).getInfo()
	if ( !parsed ) { throw new Error('The active inputBinding.xml could not be parsed; no changes were written.') }
	const backupFolder = path.join(app.getPath('userData'), 'inputSets')
	await fsPromise.mkdir(backupFolder, { recursive : true })
	const backupName = `Auto Keybind Backup FS${gameVersion} ${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}.xml`
	const backupPath = path.join(backupFolder, backupName)
	await fsPromise.copyFile(inputPath, backupPath)
	const temporaryPath = `${inputPath}.${process.pid}.keybind.tmp`
	try {
		await fsPromise.writeFile(temporaryPath, updated, 'utf8')
		await fsPromise.rename(temporaryPath, inputPath)
	} catch (err) {
		await fsPromise.rm(temporaryPath, { force : true })
		throw err
	}
	const verify = await new inputBinds(inputPath).getInfo()
	const savedAction = verify?.actionbinding?.find((entry) => entry?.$?.ACTION === action)
	const savedBinding = savedAction?.binding?.find((binding) => binding?.$?.DEVICE === 'KB_MOUSE_DEFAULT' && binding?.$?.INPUT === input && (binding?.$?.MODIFIER ?? '') === modifier)
	if ( !savedBinding ) {
		await fsPromise.copyFile(backupPath, inputPath)
		throw new Error('The key change did not verify after saving. The original profile was restored from its automatic backup.')
	}
	return { saved : true, backupName, gameVersion }
}

async function assertSavedKeybindIsEditable(inputPath, action, bindingIndex) {
	if ( bindingIndex === null || bindingIndex === undefined ) { return }
	const profile = await new inputBinds(inputPath).getInfo()
	const currentAction = profile?.actionbinding?.find((entry) => entry?.$?.ACTION === action)
	const currentBinding = currentAction?.binding?.[Number(bindingIndex)]
	if ( !currentBinding ) { throw new Error('This binding changed since the report was loaded. Rescan the collection and try again.') }
	if ( currentBinding.$?.DEVICE !== 'KB_MOUSE_DEFAULT' ) { throw new Error('Only keyboard and mouse bindings can be changed in this first editing step.') }
}

ipcMain.handle('keybind:previewEdit', async (_, payload) => {
	const { gameVersion, inputPath } = keybindEditContext(payload?.collectKey)
	const action = String(payload?.action ?? '')
	assertCollectionHasActiveKeybind(payload.collectKey, action)
	const input = String(payload?.input ?? '')
	const modifier = String(payload?.modifier ?? '')
	await assertSavedKeybindIsEditable(inputPath, action, payload?.bindingIndex)
	validateKeybindEditInput(input, modifier)
	const conflicts = await findKeybindConflicts(inputPath, action, input, modifier, gameVersion)
	const confirmationKey = crypto.createHash('sha256').update(JSON.stringify(conflicts.map((item) => item.action).sort())).digest('hex')
	return { conflicts, confirmationKey }
})

ipcMain.handle('keybind:saveEdit', (_, payload) => saveKeybindEdit(payload))

const keybindDescriptionCache = new Map()
const keybindL10nParser = new XMLParser({
	attributeNamePrefix : '@_',
	ignoreAttributes : false,
	removeNSPrefix : true,
	textNodeName : '#text',
	trimValues : true,
})

function collectModActionDescriptions(xml, actionIDs, locale) {
	const descriptions = new Map()
	let parsed
	try { parsed = keybindL10nParser.parse(xml) }
	catch { return descriptions }
	const localeOrder = [...new Set([String(locale ?? '').split(/[-_]/u)[0].toLocaleLowerCase(), 'en'].filter(Boolean))]
	const actionsByName = new Map(actionIDs.flatMap((action) => [[`input_${action}`.toLocaleLowerCase(), action], [action.toLocaleLowerCase(), action]]))
	const visit = (node) => {
		if ( Array.isArray(node) ) { for ( const item of node ) { visit(item) }; return }
		if ( node === null || typeof node !== 'object' ) { return }
		const rawName = String(node['@_name'] ?? node['@_id'] ?? '')
		const normalizedName = rawName.replace(/^\$?l10n_/iu, '').toLocaleLowerCase()
		const actionName = actionsByName.get(normalizedName)
		if ( actionName ) {
			const candidate = [...localeOrder.map((language) => node[language]), node['@_text'], node['#text']]
				.find((value) => typeof value === 'string' && value.trim() !== '')
			if ( candidate && !descriptions.has(actionName) ) { descriptions.set(actionName, candidate.trim()) }
		}
		for ( const child of Object.values(node) ) { if ( child !== node ) { visit(child) } }
	}
	visit(parsed)
	return descriptions
}

function mergeKeybindDescriptions(target, contents, actionIDs, locale) {
	if ( typeof contents !== 'string' || contents.length > 2 * 1024 * 1024 ) { return }
	for ( const [action, description] of collectModActionDescriptions(contents, actionIDs, locale) ) {
		if ( !target.has(action) ) { target.set(action, description) }
	}
}

function modLocalizationPrefix(xml) {
	return /<l10n\b[^>]*\bfilenamePrefix\s*=\s*(["'])(.*?)\1/iu.exec(xml)?.[2]
}

function keybindLocaleSuffixes(locale) {
	const language = String(locale ?? '').split(/[-_]/u)[0].toLocaleLowerCase()
	return [...new Set([language, 'en'].filter(Boolean))]
}

async function readModDirectoryKeybindDescriptions(filePath, locale, actionIDs, descriptions) {
	const modDescXML = await fsPromise.readFile(path.join(filePath, 'modDesc.xml'), 'utf8')
	const prefix = modLocalizationPrefix(modDescXML)
	if ( prefix && !prefix.split(/[\\/]+/u).includes('..') ) {
		const base = prefix.replaceAll('\\', '/')
		const localizedFiles = await Promise.all(keybindLocaleSuffixes(locale).map(async (suffix) => {
			try { return await fsPromise.readFile(path.join(filePath, `${base}_${suffix}.xml`), 'utf8') }
			catch { return null }
		}))
		for ( const contents of localizedFiles ) { mergeKeybindDescriptions(descriptions, contents, actionIDs, locale) }
	}
	mergeKeybindDescriptions(descriptions, modDescXML, actionIDs, locale)
}

function findModLocalizationEntry(entries, candidate) {
	return entries[candidate] ?? Object.values(entries).find((item) => item.name.toLocaleLowerCase() === candidate.toLocaleLowerCase())
}

async function readModZipKeybindDescriptions(filePath, locale, actionIDs, descriptions) {
	const zip = new StreamZip.async({ file : filePath })
	try {
		const entries = await zip.entries()
		const modDescEntry = Object.values(entries).find((entry) => entry.name.toLocaleLowerCase() === 'moddesc.xml')
		if ( !modDescEntry || modDescEntry.size > 2 * 1024 * 1024 ) { return }
		const modDescXML = (await zip.entryData(modDescEntry.name)).toString('utf8')
		const prefix = modLocalizationPrefix(modDescXML)
		if ( prefix && !prefix.split(/[\\/]+/u).includes('..') ) {
			const base = prefix.replaceAll('\\', '/').replace(/^\.\//u, '')
			const localizedEntries = keybindLocaleSuffixes(locale)
				.map((suffix) => findModLocalizationEntry(entries, `${base}_${suffix}.xml`))
				.filter((entry) => entry && entry.size <= 2 * 1024 * 1024)
			const localizedFiles = await Promise.all(localizedEntries.map(async (entry) => (await zip.entryData(entry.name)).toString('utf8')))
			for ( const contents of localizedFiles ) { mergeKeybindDescriptions(descriptions, contents, actionIDs, locale) }
		}
		mergeKeybindDescriptions(descriptions, modDescXML, actionIDs, locale)
	} finally { await zip.close() }
}

function cacheModKeybindDescriptions(cacheKey, descriptions) {
	keybindDescriptionCache.set(cacheKey, descriptions)
	if ( keybindDescriptionCache.size > 500 ) { keybindDescriptionCache.delete(keybindDescriptionCache.keys().next().value) }
	return descriptions
}

function profileBindingSignature(binding) {
	return JSON.stringify([
		binding.DEVICE === 'KB_MOUSE_DEFAULT' ? 'keyboard' : (binding.DEVICE ? 'controller' : ''),
		binding.INPUT ?? '', binding.MODIFIER ?? '', binding.AXISCOMPONENT ?? '', binding.INDEX ?? '',
	])
}

async function getModKeybindDescriptions(mod, locale) {
	const filePath = mod?.fileDetail?.fullPath
	if ( typeof filePath !== 'string' || !filePath ) { return new Map() }
	let stat
	try { stat = await fsPromise.stat(filePath) }
	catch { return new Map() }
	const cacheKey = `${filePath}|${stat.size}|${stat.mtimeMs}|${locale}`
	if ( keybindDescriptionCache.has(cacheKey) ) { return keybindDescriptionCache.get(cacheKey) }
	const descriptions = new Map()
	const actionIDs = Object.keys(mod.modDesc?.binds ?? {})
	try {
		if ( stat.isDirectory() ) { await readModDirectoryKeybindDescriptions(filePath, locale, actionIDs, descriptions) }
		else if ( path.extname(filePath).toLocaleLowerCase() === '.zip' ) { await readModZipKeybindDescriptions(filePath, locale, actionIDs, descriptions) }
	} catch (err) {
		serveIPC.log?.debug?.('keybind-review', `Could not read mod action descriptions from ${path.basename(filePath)}: ${err.message}`)
	}
	return cacheModKeybindDescriptions(cacheKey, descriptions)
}

async function loadGameActionDescriptions(actions, gameVersion) {
	const entries = await Promise.all([...new Set(actions)].map(async (action) => {
		const localized = await serveIPC.l10n.getText(`$l10n_input_${action}`, gameVersion, true)
		const entry = localized?.entry
		const missing = typeof entry !== 'string' || entry === `input_${action.toLocaleLowerCase()}` || /^~~.*~~$/u.test(entry)
		return [action, missing ? null : entry]
	}))
	return new Map(entries)
}

function appendKeybindGroup(keyGroups, signature, entry) {
	if ( !signature || entry.binding === '' ) { return }
	keyGroups.set(signature, [...(keyGroups.get(signature) ?? []), entry])
}

function createModKeybindRow(mod, action, declaredBinds, descriptions, profileActions, gameActionDescriptions) {
	const hasSavedAction = profileActions.has(action)
	const cachedDescription = mod.l10n?.actions?.[action]
	const localizedModDescription = descriptions.get(action)
		?? (typeof cachedDescription === 'string' ? cachedDescription : null)
		?? cachedDescription?.[serveIPC.l10n.currentLocale]
		?? cachedDescription?.en
	const bindings = hasSavedAction ? profileActions.get(action).map((binding, index) => ({
		label : [binding.MODIFIER, binding.INPUT].filter(Boolean).join(' + '),
		signature : profileBindingSignature(binding),
		index,
		device : binding.DEVICE ?? '',
	})) : (Array.isArray(declaredBinds) ? declaredBinds : [declaredBinds]).filter(Boolean).map((label) => ({ label : String(label), signature : `default:${String(label).trim().toLocaleLowerCase()}`, index : null, device : 'KB_MOUSE_DEFAULT' }))
	return {
		action,
		description : localizedModDescription ?? gameActionDescriptions.get(action),
		category : mod.modDesc?.actions?.[action] ?? 'Unknown',
		bindings,
		modName : mod.fileDetail?.shortName ?? mod.uuid,
		source : hasSavedAction ? 'profile' : 'mod-default',
	}
}

function addModRowToKeybindReport(action, row, rows, keyGroups) {
	rows.push(row)
	for ( const binding of row.bindings ) {
		appendKeybindGroup(keyGroups, binding.signature, {
			action,
			binding : binding.label,
			category : row.category,
			collectionMod : true,
			description : row.description,
			modName : row.modName,
			source : row.source,
		})
	}
}

function appendModKeybindRows(mod, descriptions, profileActions, gameActionDescriptions, rows, keyGroups) {
	for ( const [action, declaredBinds] of Object.entries(mod.modDesc?.binds ?? {}) ) {
		const row = createModKeybindRow(mod, action, declaredBinds, descriptions, profileActions, gameActionDescriptions)
		addModRowToKeybindReport(action, row, rows, keyGroups)
	}
}

async function buildCollectionModKeybindRows(collectionMods, profileActions, gameActionDescriptions, locale) {
	const mods = []
	const keyGroups = new Map()
	await collectionMods.reduce(async (previous, mod) => {
		await previous
		const descriptions = Object.keys(mod.modDesc?.binds ?? {}).length !== 0 ? await getModKeybindDescriptions(mod, locale) : new Map()
		appendModKeybindRows(mod, descriptions, profileActions, gameActionDescriptions, mods, keyGroups)
	}, Promise.resolve())
	return { keyGroups, mods }
}

function appendOtherProfileKeybinds(profileActions, collectionActionIDs, gameActionDescriptions, keyGroups) {
	for ( const [action, bindings] of profileActions.entries() ) {
		if ( collectionActionIDs.has(action) ) { continue }
		for ( const binding of bindings ) {
			const label = [binding.MODIFIER, binding.INPUT].filter(Boolean).join(' + ')
			appendKeybindGroup(keyGroups, profileBindingSignature(binding), {
				action,
				binding : label,
				category : 'Other saved action',
				collectionMod : false,
				description : gameActionDescriptions.get(action),
				modName : 'Game/profile',
				source : 'profile',
			})
		}
	}
}

ipcMain.handle('keybind:collectionReport', async (_, collectKey) => {
	await serveIPC.modCollect.renderBindConflict()
	const collection = serveIPC.modCollect.getModCollection(collectKey)
	if ( !collection ) { return { error : 'Collection not found.' } }
	const gameVersion = Number(serveIPC.modCollect.getSafeNote(collectKey, 'version')) || Number(serveIPC.storeSet.get('game_version'))
	const settingsPath = funcLib.prefs.verGet('game_settings', gameVersion)
	const inputPath = settingsPath ? path.join(path.dirname(settingsPath), 'inputBinding.xml') : ''
	const inputFileFound = Boolean(inputPath && fs.existsSync(inputPath))
	const profile = inputFileFound ? await new inputBinds(inputPath).getInfo() : null
	const profileActions = new Map()
	for ( const actionBinding of profile?.actionbinding ?? [] ) {
		const actionName = String(actionBinding?.$?.ACTION ?? '')
		if ( actionName ) { profileActions.set(actionName, (actionBinding.binding ?? []).map((binding) => binding.$ ?? {})) }
	}
	const collectionMods = serveIPC.modCollect.getModListFromCollection(collectKey).filter((mod) => !mod.fileDetail?.isDisabled)
	const collectionActionIDs = collectionMods.flatMap((mod) => Object.keys(mod.modDesc?.binds ?? {}))
	const gameActionDescriptions = await loadGameActionDescriptions([...collectionActionIDs, ...profileActions.keys()], gameVersion)
	const { keyGroups, mods } = await buildCollectionModKeybindRows(collectionMods, profileActions, gameActionDescriptions, serveIPC.l10n.currentLocale)
	appendOtherProfileKeybinds(profileActions, new Set(mods.map((mod) => mod.action)), gameActionDescriptions, keyGroups)

	const overlaps = [...keyGroups.entries()].filter(([, entries]) => entries.length > 1 && entries.some((entry) => entry.collectionMod)).map(([signature, entries]) => {
		const fingerprint = crypto.createHash('sha256').update(`${gameVersion}|${signature}|${entries.map((item) => `${item.modName}:${item.action}`).sort().join('|')}`).digest('hex').slice(0, 20)
		return { entries, fingerprint }
	})
	const intentional = serveIPC.storeSet.get('keybind_intentional_overlaps', {})
	return {
		collectionName : serveIPC.modCollect.mapCollectionToName(collectKey),
		gameVersion,
		inputFileFound,
		profileLoaded : profile !== null,
		mods,
		overlaps : overlaps.map((group) => ({ ...group, intentional : intentional?.[collectKey]?.includes(group.fingerprint) ?? false })),
	}
})

ipcMain.handle('keybind:setIntentional', (_, { collectKey, fingerprint, intentional }) => {
	const saved = serveIPC.storeSet.get('keybind_intentional_overlaps', {})
	const list = new Set(saved?.[collectKey] ?? [])
	if ( intentional ) { list.add(fingerprint) } else { list.delete(fingerprint) }
	saved[collectKey] = [...list]
	serveIPC.storeSet.set('keybind_intentional_overlaps', saved)
	return true
})

// MARK: version resolve
ipcMain.on('dispatch:version', () => { serveIPC.windowLib.createNamedWindow('version') })
ipcMain.on('dispatch:update', () => { serveIPC.windowLib.createNamedWindow('update') })
ipcMain.handle('update:list', async () => {
	if ( serveIPC.isProcessing ) {
		await new Promise((resolve) => { modQueueRunner.once('process-mods-done', resolve) })
	}
	return serveIPC.modCollect.toRenderer({
		activeCollection : serveIPC.gameSetOverride.index,
		modSites         : serveIPC.storeSites.store,
	})
})
ipcMain.handle('manifest:collections', () => getVaultCollections())
ipcMain.handle('backups:collections', () => getVaultCollections())
ipcMain.handle('backups:list', () => listCollectionBackups())
ipcMain.handle('backups:previewOldManifests', async (_, payload) => {
	try {
		return await previewOldCollectionBackups(payload)
	} catch (err) {
		return { candidates : [], count : 0, error : err.message, ok : false, totalBytes : 0 }
	}
})
ipcMain.handle('backups:deleteOldManifests', async (_, payload) => {
	try {
		return await deleteOldCollectionBackups(payload)
	} catch (err) {
		return { deleted : 0, deletedIDs : [], error : err.message, ok : false }
	}
})
ipcMain.handle('backups:create', async (_, payload) => {
	try {
		return await createCollectionBackup(payload?.collectionKey)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('backups:compare', async (_, payload) => {
	try {
		return await compareCollectionBackup(payload)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('backups:restore', async (_, payload) => {
	try {
		return await restoreCollectionBackup(payload)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('backups:recentChanges', async (_, payload) => {
	try {
		return await listRecentCollectionChanges(payload)
	} catch (err) {
		return { entries : [], ok : false, error : err.message }
	}
})
ipcMain.handle('backups:disableRecentMods', async (_, payload) => {
	try {
		return await disableRecentCollectionMods(payload)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('manifest:export', async (_, payload) => {
	try {
		return await exportCollectionManifest(payload?.collectionKey, payload?.mode)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('manifest:driveStatus', () => googleDriveStatus())
ipcMain.handle('manifest:driveLink', async () => {
	try {
		return { ...(await linkGoogleDrive()), ok : true }
	} catch (err) {
		return { ...googleDriveStatus(), ok : false, error : err.message }
	}
})
ipcMain.handle('manifest:driveDisconnect', () => ({ ...disconnectGoogleDrive(), ok : true }))
ipcMain.handle('manifest:driveOpenEdge', async (_, url) => {
	try {
		return await openGoogleDriveURLInEdge(url)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('manifest:importFile', async () => {
	try {
		return await importCollectionManifestFromFile()
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('manifest:importClipboard', async () => {
	try {
		return await importCollectionManifestFromClipboard()
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('manifest:importText', async (_, rawText) => {
	try {
		return await importCollectionManifestFromText(rawText)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('manifest:install', async (_, payload) => {
	try {
		return await installCollectionManifestMods(payload?.collectionKey, payload?.downloads)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('history:all', () => serveIPC.storeHistory.get('entries', []))
ipcMain.handle('history:clear', () => {
	serveIPC.storeHistory.set('entries', [])
	invalidateModLibrarySummary()
	return { ok : true }
})
function directImportGameVersion(descVersion) {
	// Match the descriptor ranges used by the collection scanner.
	const ranges = [[4, 6, 11], [9, 16, 13], [20, 25, 15], [31, 39, 17], [40, 53, 19], [60, 85, 22], [90, Infinity, 25]]
	const version = Number(descVersion)
	return ranges.find(([min, max]) => version >= min && version <= max)?.[2] ?? null
}

function inspectDirectVaultImport(filePath) {
	const { parsedMod } = validateModZipContents(filePath, { includeParsed : true })
	const details = parsedMod.includeDetail
	return {
		author : parsedMod.modDesc.author,
		fileName : path.basename(filePath),
		gameVersion : directImportGameVersion(parsedMod.modDesc.descVersion),
		modName : path.parse(filePath).name,
		version : parsedMod.modDesc.version,
		modIcon : parsedMod.modDesc.iconImage,
		modTypes : detectVaultModTypes(parsedMod),
		storeItems : parsedMod.modDesc.storeItems,
		scriptFiles : parsedMod.modDesc.scriptFiles,
		...equipmentSpecsFromIncludeDetail(details),
		storeItemPreviews : storeItemPreviewsFromIncludeDetail(details),
	}
}

async function resolveDirectVaultImport(source) {
	if ( source.type === 'modhub' ) {
		const result = await getModHubLatestUpdate(source.id)
		if ( !result.ok || !result.hasDownload ) { throw new Error(result.error ?? 'No downloadable mod ZIP on this ModHub page.') }
		return {
			assets : [{ name : result.assetName, url : result.downloadURL }],
			modHubID : source.id,
			modHubReleased : result.released ?? null,
			modHubScreenshots : result.screenshots ?? [],
			name : result.assetName,
			version : result.version,
		}
	}
	const api = `https://api.github.com/repos/${source.owner}/${source.repo}/releases`
	const headers = { Accept : 'application/vnd.github+json', 'User-Agent' : 'FS-Mod-Assistant' }
	const readRelease = (url) => fetchWithTimeout(url, { headers }, async (response) => {
		if ( response.status === 404 ) { return null }
		if ( !response.ok ) { throw new Error(`GitHub returned ${response.status}. Retry later if the API limit was reached.`) }
		return response.json()
	})
	let release = await readRelease(source.tag ? `${api}/tags/${encodeURIComponent(source.tag)}` : `${api}/latest`)
	if ( release === null && !source.tag ) {
		const releases = await readRelease(`${api}?per_page=30`)
		release = releases?.find((entry) => !entry.draft) ?? null
	}
	if ( !release || release.draft ) { throw new Error('No published release found. Upload local mod ZIPs using From folder instead.') }
	const assets = (release.assets ?? []).filter((asset) => typeof asset.name === 'string' && asset.name.toLowerCase().endsWith('.zip') && /^https:\/\/github\.com\//iu.test(asset.browser_download_url ?? ''))
		.map((asset) => ({ name : asset.name, url : asset.browser_download_url }))
	return { name : `${source.owner}/${source.repo}`, version : release.tag_name ?? '', detail : release.prerelease ? 'Prerelease' : '', assets }
}

async function downloadDirectVaultImport(asset, target, onSpeed = () => {}, externalSignal = null) {
	const { Readable } = require('node:stream')
	const url = new URL(asset.url)
	if ( url.protocol !== 'https:' ) { throw new Error('Only HTTPS downloads are allowed.') }
	const headers = { 'User-Agent' : 'FS-Mod-Assistant' }
	if ( /^cdn\d+\.giants-software\.com$/iu.test(url.hostname) ) { headers.Referer = 'https://www.farming-simulator.com/' }
	const controller = new AbortController()
	const abortFromCaller = () => { controller.abort(externalSignal.reason ?? new Error('Download batch cancelled by the user.')) }
	if ( externalSignal?.aborted ) { abortFromCaller() }
	else { externalSignal?.addEventListener('abort', abortFromCaller, { once : true }) }
	let idleTimer = null
	const resetIdleTimeout = () => {
		clearTimeout(idleTimer)
		idleTimer = setTimeout(() => { controller.abort(new Error('ModHub download stalled: no data received for 2 minutes.')) }, 2 * 60 * 1000)
		idleTimer.unref?.()
	}
	const totalTimer = setTimeout(() => { controller.abort(new Error('ModHub download exceeded the 60-minute limit.')) }, 60 * 60 * 1000)
	totalTimer.unref?.()
	let sampledBytes = 0
	let sampledAt = performance.now()
	const meter = new Transform({ transform(chunk, _encoding, callback) {
		sampledBytes += chunk.length
		resetIdleTimeout()
		callback(null, chunk)
	} })
	const timer = setInterval(() => {
		const now = performance.now()
		onSpeed(sampledBytes * 1000 / Math.max(1, now - sampledAt))
		sampledBytes = 0
		sampledAt = now
	}, 1000)
	try {
		resetIdleTimeout()
		const response = await fetch(url, { headers, signal : controller.signal })
		if ( !response.ok ) { throw new Error(`Download returned ${response.status}`) }
		onSpeed(0)
		await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(target, { flags : 'wx' }), { signal : controller.signal })
	} catch (err) {
		if ( controller.signal.aborted && controller.signal.reason instanceof Error ) { throw controller.signal.reason }
		throw err
	} finally {
		clearTimeout(idleTimer)
		clearTimeout(totalTimer)
		clearInterval(timer)
		externalSignal?.removeEventListener('abort', abortFromCaller)
		onSpeed(null)
	}
}

function hashDirectImportFile(filePath) {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash('sha256')
		const stream = fs.createReadStream(filePath)
		stream.on('error', reject)
		stream.on('data', (chunk) => hash.update(chunk))
		stream.on('end', () => resolve(hash.digest('hex')))
	})
}

function directImportTimeoutSignal() {
	return AbortSignal.timeout(30000)
}

async function closeDirectImportResponse(response) {
	await response.body?.cancel().catch(() => {})
}

function directImportZIPSizeCache() {
	const stored = serveIPC.storeModHubDownloads.get('zipSizes', {})
	return typeof stored === 'object' && stored !== null && !Array.isArray(stored) ? stored : {}
}

function directImportCachedSize(cache, id, version) {
	const cached = cache[id]
	const age = Date.now() - Number(cached?.checkedAt)
	if ( Number.isSafeInteger(cached?.bytes) && cached.bytes > 0 && cached.version === version && Number.isFinite(age) && age >= 0 && age < 7 * 24 * 60 * 60 * 1000 ) {
		return { bytes : cached.bytes, source : 'cached' }
	}
	return null
}

function saveDirectImportZIPSize(cache, id, version, bytes) {
	const updated = { ...cache, [id] : { bytes, checkedAt : Date.now(), version } }
	const sorted = Object.entries(updated).sort((left, right) => Number(right[1]?.checkedAt ?? 0) - Number(left[1]?.checkedAt ?? 0)).slice(0, 10000)
	serveIPC.storeModHubDownloads.set('zipSizes', Object.fromEntries(sorted))
}

function directImportResponseSize(response, ranged) {
	const contentRange = response.headers.get('content-range')
	const rangeTotal = /(?:\/|\*\/)(\d+)$/u.exec(contentRange ?? '')
	const contentLength = Number(response.headers.get('content-length'))
	if ( ranged && [206, 416].includes(response.status) && Number.isSafeInteger(Number(rangeTotal?.[1])) ) { return Number(rangeTotal[1]) }
	return Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : null
}

async function checkDirectImportZIPSize(url, headers, ranged) {
	try {
		const requestHeaders = ranged ? { ...headers, Range : 'bytes=0-0' } : headers
		const response = await fetch(url, { headers : requestHeaders, method : ranged ? 'GET' : 'HEAD', signal : directImportTimeoutSignal() })
		const accepted = response.ok || ranged && [206, 416].includes(response.status)
		if ( !accepted ) {
			const failure = `${ranged ? 'Range request' : 'HEAD'} returned HTTP ${response.status}`
			await closeDirectImportResponse(response)
			return { failure, size : null }
		}
		const size = directImportResponseSize(response, ranged)
		await closeDirectImportResponse(response)
		const failure = size === null ? ranged ? 'Range request succeeded but the server omitted Content-Range and file size' : 'HEAD succeeded but omitted the file size' : null
		return { failure, size }
	} catch (err) {
		return { failure : err instanceof Error ? err.message : String(err), size : null }
	}
}

async function measureDirectImportZIPSize(id, row = {}) {
	const modHubID = String(id)
	const version = String(row.modHubVersion ?? row.version ?? '')
	const cache = directImportZIPSizeCache()
	const cached = directImportCachedSize(cache, modHubID, version)
	if ( cached !== null ) { return cached }
	const resolved = await resolveDirectVaultImport({ id : modHubID, type : 'modhub' })
	clearModHubListingUnavailable(modHubID)
	const asset = resolved.assets?.[0]
	if ( !asset?.url ) { throw new Error('ModHub did not provide a ZIP download link for this listing.') }
	const url = new URL(asset.url)
	if ( url.protocol !== 'https:' ) { throw new Error('ModHub returned a non-HTTPS download link; size check was blocked.') }
	const headers = { 'User-Agent' : 'FS-Mod-Assistant', Referer : 'https://www.farming-simulator.com/' }
	const head = await checkDirectImportZIPSize(url, headers, false)
	if ( head.size !== null ) {
		saveDirectImportZIPSize(cache, modHubID, version, head.size)
		return { bytes : head.size, source : 'online' }
	}
	const ranged = await checkDirectImportZIPSize(url, headers, true)
	if ( ranged.size !== null ) {
		saveDirectImportZIPSize(cache, modHubID, version, ranged.size)
		return { bytes : ranged.size, source : 'range request' }
	}
	throw new Error(`Could not read ZIP size. ${head.failure}; ${ranged.failure}.`)
}

let directImportRecordSnapshot = null
let directImportVaultRoot = null
const directImportPendingRecords = new Map()
const DIRECT_IMPORT_RECORD_BATCH_SIZE = 12
let directImportModHubIDSnapshot = null
const MODHUB_UNAVAILABLE_TTL_MS = 6 * 60 * 60 * 1000
let directModHubUnavailableCache = null

function modHubUnavailableCache() {
	if ( directModHubUnavailableCache !== null ) { return directModHubUnavailableCache }
	const stored = serveIPC.storeModHubDownloads.get('unavailableListings', {})
	directModHubUnavailableCache = typeof stored === 'object' && stored !== null && !Array.isArray(stored) ? stored : {}
	return directModHubUnavailableCache
}

function isModHubListingUnavailable(id) {
	const key = String(id)
	const cache = modHubUnavailableCache()
	const entry = cache[key]
	if ( !Number.isFinite(entry?.checkedAt) ) { return false }
	const age = Date.now() - entry.checkedAt
	if ( age >= 0 && age < MODHUB_UNAVAILABLE_TTL_MS ) { return true }
	if ( Object.hasOwn(cache, key) ) {
		delete cache[key]
		serveIPC.storeModHubDownloads.set('unavailableListings', cache)
	}
	return false
}

function recordModHubListingUnavailable(id) {
	const cache = modHubUnavailableCache()
	cache[String(id)] = { checkedAt : Date.now() }
	serveIPC.storeModHubDownloads.set('unavailableListings', cache)
}

function clearModHubListingUnavailable(id) {
	const cache = modHubUnavailableCache()
	if ( !Object.hasOwn(cache, String(id)) ) { return }
	delete cache[String(id)]
	serveIPC.storeModHubDownloads.set('unavailableListings', cache)
}

async function flushDirectImportRecords() {
	if ( directImportPendingRecords.size === 0 ) { return }
	const startedAt = performance.now()
	const storePath = serveIPC.storeLibrary.path
	const tempPath = `${storePath}.${crypto.randomUUID()}.tmp`
	const records = Object.fromEntries(directImportPendingRecords)
	try {
		// Prepare the replacement in a worker. Only publish it if no other save
		// changed the source while the worker was reading or writing.
		for ( let attempt = 0; attempt < 3; attempt++ ) {
			const before = directImportStoreStamp(storePath)
			// eslint-disable-next-line no-await-in-loop -- each retry must check the latest Vault file before publishing
			await new Promise((resolve, reject) => {
				const worker = new Worker(path.join(__dirname, 'lib', 'vaultImportSaveWorker.js'), {
					workerData : { records, storePath, tempPath },
				})
				worker.once('error', reject)
				worker.once('exit', (code) => {
					if ( code === 0 ) { resolve() }
					else { reject(new Error(`Vault save worker exited with code ${code}`)) }
				})
			})
			if ( directImportStoreStamp(storePath) !== before ) { continue }
			fs.renameSync(tempPath, storePath)
			directImportPendingRecords.clear()
			invalidateModLibrarySummary({ deferDiskCleanup : true })
			logPerformanceDuration('ModHub Vault batch save', startedAt, `records=${Object.keys(records).length}`)
			return
		}
		throw new Error('Vault records changed during the save. Rescan the Vault before retrying.')
	} finally {
		await fsPromise.rm(tempPath, { force : true }).catch(() => {})
	}
}

function directImportStoreStamp(storePath) {
	const stat = fs.statSync(storePath, { bigint : true, throwIfNoEntry : false })
	return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null
}

async function registerDirectVaultImport(filePath, metadata, batchRegistration = false) {
	const hash = await hashDirectImportFile(filePath)
	const target = modLibraryFilePath(hash, metadata.fileName)
	await fsPromise.mkdir(path.dirname(target), { recursive : true })
	if ( fs.existsSync(target) ) {
		if ( await hashDirectImportFile(target) !== hash ) { throw new Error('Existing Vault ZIP failed verification. Run Vault Health before retrying.') }
	} else {
		const partial = `${target}.${crypto.randomUUID()}.partial`
		try {
			await fsPromise.copyFile(filePath, partial, fs.constants.COPYFILE_EXCL)
			if ( await hashDirectImportFile(partial) !== hash ) { throw new Error('Vault copy failed verification.') }
			await fsPromise.rename(partial, target)
		} finally { await fsPromise.rm(partial, { force : true }).catch(() => {}) }
	}
	const options = batchRegistration
		? { deferInvalidate : true, deferStore : true, records : directImportRecordSnapshot }
		: {}
	const record = await registerModLibraryFile(filePath, metadata, null, options)
	if ( batchRegistration ) {
		directImportPendingRecords.set(record.hash, directImportRecordSnapshot[record.hash])
		if ( directImportPendingRecords.size === DIRECT_IMPORT_RECORD_BATCH_SIZE ) {
			try { await flushDirectImportRecords() } catch (err) {
				serveIPC.log.warning('mod-vault', 'ModHub Vault batch save failed; will retry at the end of the run', err.message)
			}
		}
	} else if ( directImportRecordSnapshot !== null ) {
		directImportRecordSnapshot[record.hash] = { filePath : record.libraryPath, size : record.size }
	}
	if ( directImportModHubIDSnapshot !== null && metadata.modHubID !== null && typeof metadata.modHubID !== 'undefined' ) {
		directImportModHubIDSnapshot.add(String(metadata.modHubID))
	}
	return record
}

const directVaultImports = new (require('./lib/vaultImportService').VaultImportService)({
	begin : (options) => {
		if ( options.batchRegistration === true ) { directImportVaultRoot = modLibraryFolder() }
		directImportRecordSnapshot = getRawStoredModLibraryRecords()
		directImportModHubIDSnapshot = new Set(Object.values(directImportRecordSnapshot).flatMap((record) => safeModArray(record?.modHubIDs)))
	},
	download : downloadDirectVaultImport,
	size : measureDirectImportZIPSize,
	category : async (id) => {
		const metadata = await fetchModHubMetadata(id)
		return metadata?.categoryPath ?? []
	},
	end : () => {
		directImportVaultRoot = null
		directImportRecordSnapshot = null
		directImportModHubIDSnapshot = null
		directImportPendingRecords.clear()
	},
	exists : async (hash) => {
		const record = directImportRecordSnapshot?.[hash]
		if ( !record || typeof record.filePath !== 'string' ) { return false }
		try {
			const stat = await fsPromise.stat(record.filePath)
			return stat.isFile() && stat.size === record.size
		} catch { return false }
	},
	hash : hashDirectImportFile,
	insideVault : (filePath) => isPathInsideFolder(filePath, modLibraryFolder()) || sameFileSystemPath(filePath, modLibraryFolder()),
	hasModHubID : (id) => directImportModHubIDSnapshot?.has(String(id)) === true,
	inspect : inspectDirectVaultImport,
	register : registerDirectVaultImport,
	flushRegistration : flushDirectImportRecords,
	resolve : resolveDirectVaultImport,
	isModHubUnavailable : isModHubListingUnavailable,
	recordModHubUnavailable : recordModHubListingUnavailable,
	clearModHubUnavailable : clearModHubListingUnavailable,
	root : modLibraryFolder,
	temp : () => app.getPath('temp'),
})

const directImportProgress = (event) => (progress) => {
	if ( !event.sender.isDestroyed() ) { event.sender.send('vault:importProgress', progress) } else { directVaultImports.cancel(event.sender.id) }
}
ipcMain.handle('vault:importFolder', async (event, payload = {}) => {
	if ( directVaultImports.busy ) { throw new Error('An import is already running.') }
	const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
		title : 'Import mods from folder', properties : ['openDirectory'],
		defaultPath : serveIPC.storeSet.get('vaultImportFolder', app.getPath('downloads')),
	})
	if ( result.canceled ) { return null }
	const folder = result.filePaths[0]
	if ( isPathInsideFolder(folder, modLibraryFolder()) || sameFileSystemPath(folder, modLibraryFolder()) ) { throw new Error('Choose a downloads folder outside the managed Vault.') }
	serveIPC.storeSet.set('vaultImportFolder', folder)
	return withVaultMutation(() => directVaultImports.scan(event.sender.id, folder, payload.recursive === true, directImportProgress(event)), true)
})
ipcMain.handle('vault:importLinks', (event, text) => directVaultImports.resolve(event.sender.id, text, directImportProgress(event)))
ipcMain.handle('vault:importRun', async (event, selected) => {
	const result = await withVaultMutation(() => directVaultImports.run(event.sender.id, selected, directImportProgress(event)), true)
	serveIPC.windowLib.sendToValidWindow('vault', 'vault:refresh')
	return result
})
ipcMain.handle('vault:importCancel', (event) => { directVaultImports.cancel(event.sender.id) })
ipcMain.handle('modhub-downloader:review', (event, text) => directVaultImports.resolve(
	event.sender.id,
	text,
	(progress) => { if ( !event.sender.isDestroyed() ) { event.sender.send('modhub-downloader:progress', progress) } else { directVaultImports.cancel(event.sender.id) } },
	{ concurrency : 1, maxLinks : 200, modhubOnly : true, skipExistingModHub : true, sourceLabel : 'ModHub links' }
))
const modHubDownloaderScanCancellations = new Set()
ipcMain.handle('modhub-downloader:scan', async (event, gameVersion = '25') => {
	const version = String(gameVersion)
	if ( !['13', '15', '17', '19', '22', '25'].includes(version) ) { throw new Error('Choose a supported Farming Simulator version.') }
	const owner = event.sender.id
	modHubDownloaderScanCancellations.delete(owner)
	let catalogueRefresh = { supported : false, updated : false, offline : false, results : {} }
	if ( version === '22' || version === '25' ) {
		if ( !event.sender.isDestroyed() ) { event.sender.send('modhub-downloader:progress', { completed : 0, total : 0, label : 'Refreshing the latest ModHub catalogue feed…' }) }
		catalogueRefresh = { ...await funcLib.modHub.refresh(), supported : true }
	}
	if ( modHubDownloaderScanCancellations.has(owner) ) {
		modHubDownloaderScanCancellations.delete(owner)
		return { cancelled : true, rows : [], catalogueRefresh }
	}
	const listing = serveIPC.modCollect.modHubList?.mods ?? {}
	const downloaderTags = getVaultTags()
	const entries = Object.entries(listing).flatMap(([name, rawID]) => {
		const match = /^FS(\d{2})_/iu.exec(name)
		const id = Number(rawID)
		if ( match === null || match[1] !== version || !Number.isSafeInteger(id) || id <= 0 ) { return [] }
		const metadata = getCachedModHubMetadata(id)
		const categoryPath = metadata?.categoryPath?.length > 0 ? metadata.categoryPath : (metadata?.category ?? '').split(/\s+-\s+|\s*>\s*/u).filter(Boolean)
		return [{ categoryPath, customTags : downloaderTags[vaultNoteKey(name)]?.tags ?? [], game : `FS${version}`, id : String(id), name, version : serveIPC.modCollect.modHubVersionModHubId(id) ?? null }]
	}).sort((left, right) => left.name.localeCompare(right.name))
	const cachePath = version === '25' ? funcLib.modHub.path_25 : version === '22' ? funcLib.modHub.path_22 : null
	let catalogUpdatedAt = null
	if ( typeof cachePath === 'string' ) {
		try { catalogUpdatedAt = fs.statSync(cachePath).mtime.toISOString() } catch { catalogUpdatedAt = null }
	}
	try {
		const result = await directVaultImports.scanModHubCatalogue(
			owner,
			entries,
			(progress) => { if ( !event.sender.isDestroyed() ) { event.sender.send('modhub-downloader:progress', progress) } else { directVaultImports.cancel(event.sender.id) } },
			{ loadMissingTags : true }
		)
		return { ...result, catalogUpdatedAt, catalogueRefresh }
	} finally { modHubDownloaderScanCancellations.delete(owner) }
})
ipcMain.handle('modhub-downloader:reports', () => serveIPC.storeModHubDownloads.get('runs', []))
ipcMain.handle('modhub-downloader:size', (event, ids) => directVaultImports.estimateSelectedSize(event.sender.id, ids, (progress) => {
	if ( !event.sender.isDestroyed() ) { event.sender.send('modhub-downloader:progress', progress) } else { directVaultImports.cancel(event.sender.id) }
}))
ipcMain.handle('modhub-downloader:concurrency', (event, limit) => directVaultImports.setDownloadLimit(event.sender.id, limit))
ipcMain.handle('modhub-downloader:download', async (event, payload = {}) => {
	const selected = Array.isArray(payload.selected) ? payload.selected : []
	attachBackgroundCloseGuard('modhub_downloader', 'modhub-downloader:closeBlocked')
	const result = await withVaultMutation(() => directVaultImports.run(
		event.sender.id,
		selected,
		(progress) => { if ( !event.sender.isDestroyed() ) { event.sender.send('modhub-downloader:progress', progress) } else { directVaultImports.cancel(event.sender.id) } },
		{ batchRegistration : true, liveConcurrency : true, concurrency : payload.concurrency ?? 1, skipExistingModHub : true }
	), true)
	const selectedIDs = new Set(selected.map((entry) => entry?.id).filter((id) => typeof id === 'string'))
	const report = {
		completedAt : new Date().toISOString(),
		game : typeof payload.gameVersion === 'string' ? `FS${payload.gameVersion}` : null,
		items : result.rows.filter((row) => selectedIDs.has(row.id)).map((row) => ({
			detail : row.detail ?? null,
			fileName : row.assets?.[0]?.name ?? row.name,
			modHubID : row.modHubID ?? null,
			modName : row.name,
			modHubVersion : row.modHubVersion ?? row.version ?? null,
			zipVersion : row.version ?? null,
			outcome : row.status === 'Ready' ? 'Not processed' : row.status,
			url : row.source ?? null,
		})),
	}
	const reports = serveIPC.storeModHubDownloads.get('runs', [])
	serveIPC.storeModHubDownloads.set('runs', [report, ...reports].slice(0, 100))
	serveIPC.windowLib.sendToValidWindow('vault', 'vault:refresh')
	return { ...result, report }
})
ipcMain.handle('modhub-downloader:cancel', (event) => {
	modHubDownloaderScanCancellations.add(event.sender.id)
	directVaultImports.cancel(event.sender.id)
})

ipcMain.handle('vault:all', (_, payload = {}) => {
	if ( payload?.force === true ) { invalidateModLibrarySummary() }
	return getModLibrarySummary(payload?.gameVersion)
})
ipcMain.handle('vault:updateSourceURL', (_, payload = {}) => setSavedModSourceURL(payload.modName, payload.sourceURL))
ipcMain.handle('vault:collections', () => getVaultCollections())

function vaultUpdateMetadataSourceKey(payload = {}) {
	if ( payload.sourceType === 'modhub' && Number.isInteger(payload.modHubID) ) { return `modhub:${payload.modHubID}` }
	if ( typeof payload.sourceURL === 'string' && payload.sourceURL !== '' ) { return `${payload.sourceType ?? 'source'}:${payload.sourceURL}` }
	return ''
}

function vaultUpdateScanMetadataRecord(payload = {}) {
	const remote = typeof payload.remote === 'object' && payload.remote !== null ? payload.remote : {}
	return {
		assetName      : remote.assetName ?? null,
		downloadSource : remote.downloadSource ?? null,
		error          : remote.ok === true ? null : remote.error ?? 'remote_check_failed',
		hasDownload    : remote.hasDownload === true,
		lastCheckedAt  : new Date().toISOString(),
		modHubID       : Number.isInteger(payload.modHubID) ? payload.modHubID : null,
		ok             : remote.ok === true,
		released       : remote.released ?? null,
		category       : remote.category ?? null,
		categoryPath   : Array.isArray(remote.categoryPath) ? remote.categoryPath : [],
		screenshots    : mergeModHubScreenshots([remote.screenshots ?? []]),
		sourceType     : payload.sourceType ?? null,
		sourceURL      : payload.sourceURL ?? remote.url ?? null,
		url            : remote.url ?? payload.sourceURL ?? null,
		version        : typeof remote.version === 'string' ? remote.version : null,
	}
}

function updateVaultScanMetadata(payload = {}) {
	if ( Array.isArray(payload.updates) ) { return updateVaultScanMetadataBatch(payload.updates) }
	const hashes = Array.isArray(payload.hashes) ? payload.hashes.filter((hash) => typeof hash === 'string' && hash !== '') : []
	const sourceKey = vaultUpdateMetadataSourceKey(payload)
	if ( hashes.length === 0 || sourceKey === '' ) { return { count : 0, ok : true } }

	const records = getStoredModLibraryRecords()
	const count = applyVaultScanMetadataUpdate(records, payload)
	if ( count !== 0 ) {
		serveIPC.storeLibrary.set('records', records)
		invalidateModLibrarySummary()
	}
	return { count, ok : true }
}

function updateVaultScanMetadataBatch(updates = []) {
	const records = getStoredModLibraryRecords()
	let count = 0
	for ( const update of updates ) {
		count += applyVaultScanMetadataUpdate(records, update)
	}
	if ( count !== 0 ) {
		serveIPC.storeLibrary.set('records', records)
		invalidateModLibrarySummary()
	}
	return { count, ok : true }
}

// eslint-disable-next-line complexity
function applyVaultScanMetadataUpdate(records, payload = {}) {
	const hashes = Array.isArray(payload.hashes) ? payload.hashes.filter((hash) => typeof hash === 'string' && hash !== '') : []
	const sourceKey = vaultUpdateMetadataSourceKey(payload)
	if ( hashes.length === 0 || sourceKey === '' ) { return 0 }

	const scanMetadata = vaultUpdateScanMetadataRecord(payload)
	let count = 0
	for ( const hash of hashes ) {
		const record = records[hash]
		if ( typeof record !== 'object' || record === null ) { continue }
		record.updateChecks = typeof record.updateChecks === 'object' && record.updateChecks !== null && !Array.isArray(record.updateChecks) ? record.updateChecks : {}
		record.updateChecks[sourceKey] = scanMetadata
		if ( payload.sourceType === 'modhub' && scanMetadata.ok ) {
			record.modHubIDs = uniqueCleanArray([...(record.modHubIDs ?? []), payload.modHubID === null || typeof payload.modHubID === 'undefined' ? null : payload.modHubID.toString()])
			record.modHubReleasedDates = uniqueCleanArray([...(record.modHubReleasedDates ?? []), scanMetadata.released])
			if ( typeof scanMetadata.category === 'string' && scanMetadata.category !== '' ) {
				record.modHubCategories = uniqueCleanArray([...(record.modHubCategories ?? []), scanMetadata.category])
			}
			const categoryPath = Array.isArray(scanMetadata.categoryPath) ? scanMetadata.categoryPath.join(' > ') : ''
			if ( categoryPath !== '' ) { record.modHubCategoryPaths = uniqueCleanArray([...(record.modHubCategoryPaths ?? []), categoryPath]) }
			record.modHubScreenshots = mergeModHubScreenshots([record.modHubScreenshots ?? [], scanMetadata.screenshots ?? []])
			record.modHubVersions = uniqueCleanArray([...(record.modHubVersions ?? []), scanMetadata.version])
		}
		count++
	}
	return count
}

ipcMain.handle('vault:updateScanMetadata', (_, payload) => {
	if ( directImportVaultRoot !== null ) { return { count : 0, ok : false, error : 'Wait for the ModHub download run to finish.' } }
	flushUpdateMetadataCache()
	return updateVaultScanMetadata(payload)
})

function decorateVaultUpdateDownloadResult(download, result) {
	return {
		...result,
		candidateKey : download?.candidateKey ?? null,
		sourceType   : download?.sourceType ?? null,
		sourceURL    : download?.sourceURL ?? null,
	}
}

function failedVaultUpdateDownloadResult(download, err) {
	const versionMismatch = vaultUpdateVersionMismatchDetails(err.message)
	return {
		candidateKey : download?.candidateKey ?? null,
		downloadedVersion : versionMismatch?.downloadedVersion ?? null,
		error        : err.message,
		errorCode    : versionMismatch === null ? 'download-failed' : 'package-mismatch',
		expectedVersion : versionMismatch?.expectedVersion ?? null,
		fileName     : typeof download?.fileName === 'string' ? download.fileName : '',
		modName      : typeof download?.modName === 'string' ? download.modName : '',
		ok           : false,
		sourceType   : download?.sourceType ?? null,
		sourceURL    : download?.sourceURL ?? null,
		version      : typeof download?.version === 'string' ? download.version : '',
	}
}

function vaultUpdateVersionMismatchDetails(message) {
	if ( typeof message !== 'string' ) { return null }
	const match = message.match(/contains version\s+([^,]+),\s+but version\s+([^\s]+)\s+was expected/iu)
	return match === null ? null : {
		downloadedVersion : match[1],
		expectedVersion   : match[2],
	}
}

async function downloadVaultUpdateWithResult(download) {
	try {
		const result = await downloadUpdateToVault(download, { vaultOnly : true })
		return decorateVaultUpdateDownloadResult(download, result)
	} catch (err) {
		return failedVaultUpdateDownloadResult(download, err)
	}
}

function vaultUpdateDownloadBatchResult(results) {
	const failures = results.filter((result) => !result.ok)
	const successes = results.filter((result) => result.ok)
	return {
		count : successes.length,
		error : failures.length === 0 ? null : `${failures.length} Vault update download${failures.length === 1 ? '' : 's'} failed.`,
		failedCount : failures.length,
		ok : failures.length === 0,
		results,
	}
}

ipcMain.handle('vault:updateDownloadSelected', async (event, downloads) => {
	try {
		if ( !Array.isArray(downloads) || downloads.length === 0 ) {
			return { ok : false, error : 'No downloadable Vault updates were selected.' }
		}
		const results = []
		const startedAt = Date.now()
		for ( const [index, download] of downloads.entries() ) {
			if ( !event.sender.isDestroyed() ) {
				event.sender.send('vault:updateTaskProgress', {
					current : index,
					modName : download.modName,
					phase : 'downloading',
					state : 'starting',
					total : downloads.length,
				})
			}
			// eslint-disable-next-line no-await-in-loop
			const result = await downloadVaultUpdateWithResult(download)
			results.push(result)
			if ( !event.sender.isDestroyed() ) {
				const current = index + 1
				const elapsedMS = Date.now() - startedAt
				event.sender.send('vault:updateTaskProgress', {
					current,
					elapsedMS,
					modName : download.modName,
					phase : 'downloading',
					state : result.ok ? 'complete' : 'failed',
					total : downloads.length,
				})
			}
		}
		invalidateModLibrarySummary()
		return vaultUpdateDownloadBatchResult(results)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:prepareCollectionsForUpdateScan', async (event) => {
	if ( !serveIPC.isFoldersDirty ) { return { changed : false } }
	return withVaultMutation(async () => {
		if ( !serveIPC.isFoldersDirty ) { return { changed : false } }
		sendVaultUpdateTaskProgress(event, {
			current : 0,
			message : 'Collection folder changes are pending. Rescanning all tracked collections before checking updates.',
			modName : 'Refreshing tracked collection folders',
			phase : 'collections',
			state : 'working',
			total : 1,
		})
		await processModFoldersAndWait()
		sendVaultUpdateTaskProgress(event, {
			current : 1,
			message : 'Folder scan complete. Adding all tracked collection mods to the Vault before checking update sources.',
			modName : 'Tracked collection folders refreshed',
			phase : 'collections',
			state : 'complete',
			total : 1,
		})
		const importResult = await importCollectionsToVault((progress) => {
			sendVaultUpdateTaskProgress(event, {
				current : progress.current,
				message : 'Importing all eligible ZIP mods from tracked collections into the Vault.',
				modName : `Adding collection mods to the Vault (${progress.label})`,
				phase : 'collections',
				state : 'working',
				total : progress.total,
			})
		})
		sendVaultUpdateTaskProgress(event, {
			current : importResult.scanned,
			message : 'Collection refresh complete. Preparing the Vault update scan.',
			modName : 'Collection mods added to Vault',
			phase : 'collections',
			state : 'complete',
			total : importResult.scanned,
		})
		return {
			changed : true,
			collections : serveIPC.modCollect.collections.size,
			imported : importResult.imported,
			errors : importResult.errors.length,
			scanned : importResult.scanned,
			skipped : importResult.skipped,
		}
	}, true)
})
ipcMain.handle('vault:copyPreview', async (_, payload) => {
	try {
		return await previewVaultCopyToCollection(payload)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.on('vault:setBusy', (event, busy) => {
	if ( busy === true ) {
		vaultWindowBusy.add(event.sender.id)
		return
	}
	vaultWindowBusy.delete(event.sender.id)
})
ipcMain.handle('vault:copyBatchToCollection', async (event, payload) => {
	try {
		const progressCallback = (progress) => {
			if ( event.sender.isDestroyed() ) { return }
			event.sender.send('vault:progress', {
				...progress,
				operation : 'copyBatchToCollection',
			})
		}
		return await copyVaultRecordsToCollectionBatch({
			...payload,
			progressCallback,
		})
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:copyToCollection', async (_, payload) => {
	try {
		return await copyVaultRecordToCollection(payload)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:exportRecoveryManifest', async (event) => {
	try {
		return await exportVaultRecoveryManifest(event)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:backupWithoutAutomaticSource', async (event) => {
	try {
		return await backupVaultModsWithoutAutomaticSource(event)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:importRecoveryManifest', async (event) => {
	try {
		return await importVaultRecoveryManifest(event)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:finishDeferredCopyScan', (_, payload) => {
	try {
		return finishDeferredVaultCollectionCopyScan(payload)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:cleanupUnused', async (_, payload) => {
	try {
		return await cleanupUnusedModLibraryFiles(payload)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:setKeepPinned', (_, payload) => {
	try {
		return setModLibraryKeepPinned(payload)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:setRetentionCount', (_, payload) => {
	try {
		return setModLibraryRetentionCount(payload)
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:importCollections', (event) => importCollectionsToVault((progress) => {
	if ( !event.sender.isDestroyed() ) { event.sender.send('vault:progress', { operation : 'importCollections', ...progress }) }
}))
ipcMain.handle('vault:moveFolder', async (event) => {
	try {
		return await moveModLibraryFolder((progress) => {
			if ( !event.sender.isDestroyed() ) { event.sender.send('vault:progress', { operation : 'moveFolder', ...progress }) }
		}, null, BrowserWindow.fromWebContents(event.sender))
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:wipeForTesting', async () => {
	try {
		return await wipeModLibraryForTesting()
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:openFolder', () => shell.openPath(modLibraryFolder()))
ipcMain.handle('vault:openDetail', (_, payload) => {
	const detailTarget = vaultDetailTarget(payload)
	if ( detailTarget === null ) {
		return { ok : false, error : 'No monitored collection currently contains this mod.' }
	}
	openDetailWindow(detailTarget, 'vault')
	return { ok : true }
})
ipcMain.handle('vault:refreshModHub', (event) => {
	const senderID = event.sender.id
	vaultModHubRefreshCancellations.delete(senderID)
	return refreshVaultModHubMetadata((progress) => {
		if ( !event.sender.isDestroyed() ) { event.sender.send('vault:progress', { operation : 'refreshModHub', ...progress }) }
	}, () => vaultModHubRefreshCancellations.has(senderID)).finally(() => vaultModHubRefreshCancellations.delete(senderID))
})
ipcMain.on('vault:cancelRefreshModHub', (event) => { vaultModHubRefreshCancellations.add(event.sender.id) })
ipcMain.handle('vault:saveNote', async (_, payload) => {
	try {
		return { ok : true, ...saveVaultNote(payload) }
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('vault:saveTags', async (_, payload) => {
	try {
		return { ok : true, ...saveVaultTags(payload) }
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
async function runCollectionRollback(event, entry, choice = null) {
	const onStage = (stage) => {
		if ( !event.sender.isDestroyed() ) { event.sender.send('update:rollbackProgress', { stage }) }
	}
	const isUpdate = choice?.kind === 'update'
	try {
		onStage(isUpdate ? 'verifyUpdate' : 'verify')
		const restored = await withVaultMutation(() => rollbackHistoryEntry(entry, onStage, choice))
		addCollectionHistoryEntry({
			action           : isUpdate ? 'update_applied' : 'update_rolled_back',
			currentHash      : isUpdate ? restored.rollbackHash : null,
			currentLibraryPath : isUpdate ? restored.rollbackPath : null,
			backupHash       : restored.backupHash,
			backupPath       : restored.backupPath,
			collectionName   : restored.collectionName,
			currentVersion   : restored.currentVersion,
			fileName         : restored.fileName,
			integrityChecked : true,
			integrityVersion : restored.currentVersion,
			modName          : restored.modName,
			previousVersion  : restored.previousVersion,
			replacedExisting : restored.backupPath !== null,
			rollbackHash     : isUpdate ? null : restored.rollbackHash,
			rollbackVersion  : isUpdate ? null : restored.rollbackVersion,
			source           : isUpdate ? 'Vault' : 'Rollback',
			sourceURL        : restored.sourceURL,
			stagedPath       : restored.rollbackPath,
			targetPath       : restored.targetPath,
		})
		onStage('refresh')
		let refreshWarning
		try {
			await refreshCollectionAfterUpdate()
		} catch (err) {
			serveIPC.log.warning('update', 'Could not refresh the main mod list after version change', err.message)
			refreshWarning = 'Could not refresh the main mod list. Use Reload collections to update the display.'
		}
		const modColUUID = getCollectionModRecord(entry.collectionKey, restored.modName)?.colUUID
		return { modColUUID, ok : true, refreshWarning, version : restored.currentVersion }
	} catch (err) {
		serveIPC.log.warning('update', 'Mod version change failed', err.message)
		return { ok : false, error : err.message }
	}
}

ipcMain.handle('history:rollbackEntry', (event, entry) => runCollectionRollback(event, entry))
ipcMain.handle('update:hasRollbackBackup', (_, update) => hasRollbackBackup(update))
ipcMain.handle('update:rollbackEntries', (_, update) => getRollbackEntries(update))
ipcMain.handle('update:rollbackEntry', (event, update) => {
	const entry = getRollbackEntries(update).find((candidate) => candidate.backupPath === update.backupPath)
	if ( !entry ) { return { ok : false, error : 'That older backup is no longer available.' } }
	return runCollectionRollback(event, { ...entry, collectionKey : update.collectionKey }, { version : entry.previousVersion })
})
ipcMain.handle('update:rollbackLatest', (event, update) => {
	const entry = getLatestRollbackEntry(update)
	if ( entry === null ) { return { ok : false, error : 'No older backup was found for this mod.' } }
	return runCollectionRollback(event, { ...entry, collectionKey : update.collectionKey }, { version : entry.previousVersion })
})

async function mainModVersionChoices(modID) {
	const index = await getVaultVersionIndex()
	const mod = typeof modID === 'string' ? serveIPC.modCollect.modColUUIDToRecord(modID) : null
	const targetPath = installedModZIP(mod)
	if ( targetPath === null ) { return { currentVersion : null, choices : [] } }
	const collectionKey = mod.currentCollection
	const modName = mod.fileDetail.shortName
	const currentVersion = mod.modDesc?.version ?? null
	const older = olderCollectionBackups(mod, collectionBackupIndex()).map((entry) => ({
		entry     : { ...entry, collectionKey },
		id        : `rollback:${crypto.createHash('sha256').update(entry.backupPath).digest('hex')}`,
		kind      : 'rollback',
		timestamp : entry.timestamp,
		version   : entry.previousVersion,
	}))
	const newer = newerVaultVersions(mod, targetPath, index).map((record) => ({
		entry : {
			backupHash     : record.hash,
			backupPath     : record.filePath,
			collectionKey,
			collectionName : serveIPC.modCollect.mapCollectionToName(collectionKey),
			fileName       : path.basename(targetPath),
			modName,
			sourceURL      : record.sourceURL,
			targetPath,
		},
		id        : `vault:${record.hash}`,
		kind      : 'update',
		timestamp : null,
		version   : record.version,
	}))
	return { currentVersion, choices : [...older, ...newer] }
}

ipcMain.handle('main:modVersionAvailability', async (_, modIDs) => {
	if ( !Array.isArray(modIDs) || modIDs.length === 0 ) { return {} }
	const index = await getVaultVersionIndex()
	const backups = collectionBackupIndex()
	const result = {}
	for ( const id of modIDs ) {
		if ( typeof id !== 'string' ) { continue }
		const mod = serveIPC.modCollect.modColUUIDToRecord(id)
		const filePath = installedModZIP(mod)
		if ( filePath === null ) { continue }
		const older = olderCollectionBackups(mod, backups).length !== 0
		const newer = newerVaultVersions(mod, filePath, index).length !== 0
		if ( older || newer ) { result[id] = { older, newer } }
	}
	return result
})

ipcMain.handle('main:rollbackChoices', async (_, modID) => {
	const { currentVersion, choices } = await mainModVersionChoices(modID)
	return { currentVersion, choices : choices.map(({ id, kind, timestamp, version }) => ({ id, kind, timestamp, version })) }
})
ipcMain.handle('main:restoreRollbackChoice', async (event, { modID, id } = {}) => {
	const { choices } = await mainModVersionChoices(modID)
	const selected = choices.find((choice) => choice.id === id)
	if ( !selected ) { return { ok : false, error : 'That version is no longer available for this mod. Reopen the version picker.' } }
	return runCollectionRollback(event, selected.entry, selected)
})

ipcMain.handle('update:vaultAvailability', (_, updates) => {
	try {
		if ( !Array.isArray(updates) ) { return [] }
		return updates.map((update) => {
			const cached = findCachedModLibraryFile({
				modName   : update?.modName,
				sourceURL : update?.sourceURL ?? null,
				version   : update?.version,
			})
			return {
				hash      : cached?.hash ?? null,
				inVault  : cached !== null,
				modName   : typeof update?.modName === 'string' ? update.modName : '',
				sourceType : update?.sourceType ?? null,
				vaultFileName : cached?.fileName ?? null,
				version   : typeof update?.version === 'string' ? update.version : '',
			}
		})
	} catch (err) {
		return { ok : false, error : err.message }
	}
})
ipcMain.handle('update:downloadApplySelected', async (event, downloads) => {
	const results = []
	let failedDownloadIndex = null
	let error = null
	const sendProgress = (stage, modName = '', completed = results.length) => {
		const sender = event?.sender
		if ( sender && !sender.isDestroyed() ) {
			sender.send('update:applyProgress', { completed, modName, stage, total : downloads.length })
		}
	}
	try {
		if ( !Array.isArray(downloads) || downloads.length === 0 ) {
			return { ok : false, error : 'No downloadable updates selected' }
		}

		const backupFolder = path.join(app.getPath('userData'), 'update-backups')
		await fsPromise.mkdir(backupFolder, { recursive : true })

		await downloads.reduce(async (previousCount, download) => {
			const count = await previousCount
			failedDownloadIndex = count
			sendProgress('prepare', download.modName)
			const updateResult = await downloadToVaultAndApplyUpdate(download, (stage) => sendProgress(stage, download.modName))
			results.push({ ...download, collectionName : updateResult.collectionName, ok : true, vaultFileName : updateResult.vaultFileName, vaultFirst : true })
			failedDownloadIndex = null
			addCollectionHistoryEntry({
				action           : 'update_applied',
				backupHash       : updateResult.backupHash,
				backupPath       : updateResult.backupPath,
				collectionName   : updateResult.collectionName,
				currentHash      : updateResult.currentHash,
				currentLibraryPath : updateResult.currentLibraryPath,
				currentVersion   : download.version ?? null,
				fileName         : updateResult.fileName ?? download.fileName,
				integrityChecked : true,
				integrityVersion : updateResult.integrityVersion ?? download.version ?? null,
				modName          : download.modName,
				previousVersion  : updateResult.previousVersion ?? null,
				replacedExisting : updateResult.replacedExisting ?? updateResult.backupPath !== null,
				source           : `Vault (${updateResult.sourceLabel ?? updateSourceTypeLabel(download.sourceType)}${updateResult.vaultReused === true ? ' cached' : ''})`,
				sourceURL        : download.sourceURL,
				stagedPath       : null,
				targetPath       : updateResult.targetPath,
			})
			return count + 1
		}, Promise.resolve(0))
	} catch (err) {
		error = err.message
		const succeeded = results.length
		serveIPC.log.warning('update', 'Via Vault failed', err.message)
		if ( Array.isArray(downloads) ) {
			for ( const [index, download] of downloads.slice(succeeded).entries() ) {
				const failed = index + succeeded === failedDownloadIndex
				results.push({ ...download, ok : false, skipped : !failed, error : failed ? err.message : 'Not attempted because the update run stopped after an error.' })
			}
		}
	}
	const count = results.filter((result) => result.ok).length
	if ( count > 0 ) {
		try {
			sendProgress('refresh', '', count)
			await refreshCollectionAfterUpdate()
		} catch (err) {
			serveIPC.log.warning('update', 'Could not refresh the main mod list after Via Vault', err.message)
			const refreshError = 'Could not refresh the main mod list. Use Reload collections to update the display.'
			error = error === null ? refreshError : `${error} ${refreshError}`
		}
	}
	return error === null ? { count, ok : true, results } : { count, ok : false, error, results }
})
ipcMain.on('dispatch:resolve', (_, key) => { serveIPC.windowLib.createNamedWindow('resolve', { shortName : key }) })

// MARK: debug log
ipcMain.on('debug:log', (_e, level, process, ...args) => { serveIPC.log[level](process, ...args) })
ipcMain.handle('debug:all', () => serveIPC.log.htmlLog )
ipcMain.on('dispatch:debug', () => {
	serveIPC.isDebugDanger = false
	serveIPC.windowLib.createNamedWindow('gamelog', { view : 'assistant' })
})

// MARK: misc window.
ipcMain.on('dispatch:changelog', () => { serveIPC.windowLib.createNamedWindow('change') } )
ipcMain.on('dispatch:find', () => { serveIPC.windowLib.createNamedWindow('find') } )
ipcMain.on('select:withText', (_, id, txt) => {
	serveIPC.windowLib.sendAndFocusValid('main', 'select:withText', id, txt)
})
ipcMain.on('dispatch:game', ()         => { funcLib.gameLauncher() })
ipcMain.on('dispatch:about', ()        => { serveIPC.windowLib.createNamedWindow('about') })
ipcMain.on('dispatch:help', ()         => { serveIPC.windowLib.createNamedWindow('about') })
ipcMain.on('main:openReleasePage', () => {
	const appVersion = app.getVersion().toString()
	const releaseTag = appVersion.startsWith('v') ? appVersion : `v${appVersion}`
	shell.openExternal(`https://github.com/Blacknight78/FSG_Mod_Assistant/releases/tag/${releaseTag}`)
})
ipcMain.on('win:clipboard', (_, value) => clipboard.writeText(value, 'selection') )
ipcMain.on('win:openURL',   (_, url)   => { shell.openExternal(url) })
ipcMain.on('win:close',     (e)        => {
	const targetWindow = BrowserWindow.fromWebContents(e.sender)
	if ( targetWindow === null ) { return }
	const blockers = activeCloseBlockers()
	if ( blockers.length !== 0 ) {
		const winName = namedWindowFromWebContents(e.sender)
		if ( winName === 'vault' ) {
			showBackgroundCloseBlockedWarning(targetWindow, 'vault', 'vault:closeBlocked', blockers)
			return
		}
		if ( winName === 'main' ) {
			showCloseBlockedWarning(blockers)
			return
		}
	}
	targetWindow.close()
})
ipcMain.handle('app:closeAnyway', () => {
	closeAppAnyway = true
	if ( serveIPC.windowLib.isValid('main') ) {
		serveIPC.windowLib.win.main.close()
	} else {
		app.quit()
	}
	return true
})
ipcMain.handle('app:confirmResponse', (_, payload) => {
	const requestID = typeof payload?.id === 'string' ? payload.id : ''
	const resolve = appConfirmRequests.get(requestID)
	if ( typeof resolve !== 'function' ) { return false }
	appConfirmRequests.delete(requestID)
	resolve(payload.confirmed === true)
	return true
})

ipcMain.on('main:minimizeToTray',   () => { serveIPC.windowLib.sendToTray() })
ipcMain.on('main:runUpdateInstall', () => {
	if ( serveIPC.modCollect.updateIsReady ) {
		serveIPC.autoUpdater.quitAndInstall()
	} else {
		serveIPC.log.debug('auto-update', 'Auto-Update Called Before Ready.')
	}
})


// MARK: app status flags
ipcMain.handle('state:all', () => { return {
	botStatus          : serveIPC.modCollect.botDetails,
	dangerDebug        : serveIPC.isDebugDanger,
	foldersDirty       : serveIPC.isFoldersDirty,
	gameRunning        : serveIPC.isGameRunning,
	gameRunningEnabled : serveIPC.isGamePolling,
	keepLoaderModal    : serveIPC.isProcessing || serveIPC.isDownloading || serveIPC.isZipExporting,
	pinMini            : serveIPC.windowLib.isAlwaysOnTop('mini'),
	prefDanger         : serveIPC.isPrefWrong,
	updateReady        : serveIPC.modCollect.updateIsReady,
}})

// MARK: refresh status
function refreshTransientStatus() {
	serveIPC.windowLib.sendToValidWindow('main', 'status:all')
	serveIPC.windowLib.sendToValidWindow('mini', 'status:all')
}

// MARK: refresh list
function refreshClientModList(closeLoader = true) {
	const startedAt = performance.now()
	// DATA STRUCT - send mod list
	const currentVersion = funcLib.prefs.ver()
	const pollGame       = serveIPC.storeSet.get('poll_game', true)
	serveIPC.isGamePolling = currentVersion > 17 && pollGame
	
	// updateGameRunning()
	const publication = serveIPC.windowLib.sendModList(
		{
			activeCollection       : serveIPC.gameSetOverride.index,
			cacheGameSave          : serveIPC.cacheGameSave,
			currentLocale          : serveIPC.l10n.currentLocale,
			devControls            : serveIPC.devControls,
			foldersDirty           : serveIPC.isFoldersDirty,
			foldersEdit            : serveIPC.isFoldersEdit,
			gameRunning            : serveIPC.isGameRunning,
			gameRunningEnable      : serveIPC.isGamePolling,
			isDev                  : !app.isPackaged,
			l10n                   : {
				disable    : __('override_disabled'),
				unknown    : __('override_unknown'),
			},
			modSites               : serveIPC.storeSites.store,
			pinMini                : serveIPC.windowLib.isAlwaysOnTop('mini'),
			showMini               : serveIPC.windowLib.isVisible('mini'),
		},
		'mods:list',
		'main',
		closeLoader
	)
	serveIPC.windowLib.sendToValidWindow('version', 'win:forceRefresh')
	logPerformanceDuration('Client mod list refresh dispatch', startedAt, `closeLoader=${closeLoader.toString()}`)
	return publication
}

function refreshUpdateList() {
	// The scan completion refresh sends the definitive list. Sending an early list here
	// can briefly report no ModHub updates and starts duplicate remote checks.
	if ( serveIPC.isProcessing ) { return }
	serveIPC.windowLib.sendModList({
		activeCollection : serveIPC.gameSetOverride.index,
		modSites         : serveIPC.storeSites.store,
	}, 'mods:list', 'update', false)
}


// MARK: FILE OPS
ipcMain.handle('file:operation', async (event, payload) => {
	const operations = Array.isArray(payload) ? payload : payload?.operations
	const operationId = Array.isArray(payload) ? null : payload?.operationId ?? null
	return funcLib.fileOperation.process(operations, (progress) => {
		if ( event.sender.isDestroyed() ) { return }
		event.sender.send('files:batchStatus', { operationId, ...progress })
	})
})


// MARK: run scan
async function processModFolders(force = false) {
	if ( serveIPC.isProcessing ) { return }
	if ( !force && !serveIPC.isFoldersDirty ) {
		serveIPC.log.info('performance', 'Mod folder scan skipped; folders are clean')
		serveIPC.loadWindow.hide(500)
		return
	}

	modFolderScanStartedAt = performance.now()
	serveIPC.isProcessing = true
	serveIPC.isPrefWrong  = false

	serveIPC.loadWindow.open('mods')
	serveIPC.loadWindow.total(0, true)
	serveIPC.loadWindow.current(0, true)
	serveIPC.loadWindow.doReady(async () => {
		const data = vaultStore === null ? await loadVaultStartupData() : null
		funcLib.processor.readOnDisk(vaultStore === null ? data?.records : null)
	})
}

// MARK: run scan (post)
modQueueRunner.on('process-mods-done', () => {
	if ( modFolderScanStartedAt !== null ) {
		logPerformanceDuration('Mod folder scan', modFolderScanStartedAt, `collections=${serveIPC.modCollect.collections.size.toString()} mods=${serveIPC.modCollect.totalModCount.toString()}`)
		modFolderScanStartedAt = null
	}
	invalidateModLibrarySummary()
	funcLib.general.toggleFolderDirty(false)
	funcLib.gameSet.read()
	funcLib.gameSet.gameXML(25)
	funcLib.gameSet.gameXML(22)
	funcLib.gameSet.gameXML(19)
	funcLib.gameSet.gameXML(17)
	funcLib.gameSet.gameXML(15)
	funcLib.gameSet.gameXML(13)
	serveIPC.isProcessing = false
	modListPublicationAfterScan = refreshClientModList()
	modListPublicationAfterScan.catch((err) => {
		serveIPC.log.warning('mod-processor', 'Could not publish the scanned mod list', err.message)
	})
	if ( serveIPC.windowLib.isValid('vault') ) { scheduleModLibraryIndexesAfterScan(2500) }

	if ( serveIPC.modCollect.isDangerMods ) {
		const trashPromises = []
		const currentSavedIgnoreList = new Set(serveIPC.storeSet.get('suppress_malware', []))

		for (const thisBadMod of serveIPC.modCollect.dangerMods ) {
			// Ignore during run, we answered once.
			if ( serveIPC.ignoreMalwareList.has(thisBadMod) ) { continue }

			const thisMod = serveIPC.modCollect.modColUUIDToRecord(thisBadMod)

			// not sure why, but sometimes this data is stale.
			if ( thisMod === null ) { continue }

			// Always ignore, user has whitelisted file
			if ( currentSavedIgnoreList.has(thisMod.fileDetail.shortName) ) { continue }
			// Always ignore, file added to master whitelist
			if ( serveIPC.whiteMalwareList.includes(thisMod.fileDetail.shortName) ) { continue }

			const thisMessage = [
				__('malware_dialog_intro'),
				'\n\n',
				__('malware_dialog_shortname'), ' : ', thisMod.fileDetail.shortName, '\n',
				__('malware_dialog_path'), ' : ', thisMod.fileDetail.fullPath, '\n',
				'\n',
				__('malware_dialog_outro'),
			].join('')

			const userChoice = dialog.showMessageBoxSync(serveIPC.windowLib.win.main, {
				cancelId  : 1,
				defaultId : 0,
				message   : thisMessage,
				title     : __('malware_dialog_title'),
				type      : 'question',
		
				buttons : [
					serveIPC.__('malware_button_delete'),
					serveIPC.__('malware_button_keep'),
					serveIPC.__('malware_button_false'),
				],
			})
			switch (userChoice) {
				case 0: {
					// delete the file.
					const fileName = path.basename(thisMod.fileDetail.fullPath)
					const pathName = serveIPC.modCollect.modColUUIDToFolder(thisBadMod)

					trashPromises.push(
						shell.trashItem(path.join(pathName, fileName)).then(() => {
							serveIPC.log.warning('malware-detector', 'Sent to trash', thisMod.fileDetail.fullPath)
							funcLib.general.toggleFolderDirty(true)
						}).catch((err) => {
							serveIPC.log.danger('malware-detector', 'Unable to remove', thisMod.fileDetail.fullPath, err)
						})
					)
					break
				}
				case 2:
					// whitelist the file, forever
					currentSavedIgnoreList.add(thisMod.fileDetail.shortName)
					serveIPC.storeSet.set('suppress_malware', [...currentSavedIgnoreList])
					serveIPC.log.warning('malware-detector', 'Whitelisted forever', thisMod.fileDetail.shortName)
					break
				default:
					// keep the file for this session only
					serveIPC.ignoreMalwareList.add(thisBadMod)
					serveIPC.log.warning('malware-detector', 'Ignoring for this session', thisMod.fileDetail.shortName)
					break
			}
		}
		Promise.allSettled(trashPromises).then(() => {
			funcLib.general.doChangelog()
			if ( trashPromises.length !== 0 ) { processModFolders() }
		})
	} else {
		funcLib.general.doChangelog()
	}
})

// MARK: APP START
function configureModHubImageRequests(targetSession) {
	targetSession.webRequest.onBeforeSendHeaders({ urls : ['https://*.giants-software.com/modHub/storage/*'] }, (details, callback) => {
		const headers = { ...details.requestHeaders }
		const url = new URL(details.url)
		// The official CDN rejects embedded screenshots without the ModHub referrer.
		if ( details.resourceType === 'image' && /^cdn\d+\.giants-software\.com$/iu.test(url.hostname) ) {
			for ( const name of Object.keys(headers) ) {
				if ( name.toLowerCase() === 'referer' ) { delete headers[name] }
			}
			headers.Referer = 'https://www.farming-simulator.com/'
		}
		callback({ requestHeaders : headers })
	})
}

app.whenReady().then(() => {
	configureModHubImageRequests(session.defaultSession)
	if ( gotTheLock ) {
		logPerformanceDuration('Electron app ready', appStartupStartedAt)
		if ( serveIPC.storeSet.has('force_lang') && serveIPC.storeSet.get('lock_lang', false) ) {
			// If language is locked, switch to it.
			serveIPC.l10n.currentLocale = serveIPC.storeSet.get('force_lang')
		}

		const shellSetupStartedAt = performance.now()
		if (process.platform === 'win32') {
			app.setAppUserModelId('jtsage.fsmodassist')
		}

		serveIPC.windowLib.tray = new Tray(serveIPC.icon.tray)
		serveIPC.windowLib.tray.setToolTip('FSG Mod Assist')
		serveIPC.windowLib.tray.on('click', () => { serveIPC.windowLib.win.main.show() })
		serveIPC.windowLib.trayContextMenu()
		logPerformanceDuration('Shell and tray setup', shellSetupStartedAt)

		const modHubRefreshStartedAt = performance.now()
		funcLib.modHub.refresh()
		logPerformanceDuration('ModHub refresh request dispatch', modHubRefreshStartedAt)

		// 6 hour timer on refresh
		serveIPC.interval.modHub = setInterval(() => { funcLib.modHub.refresh() }, (216e5))

		app.on('second-instance', (_, argv) => {
			// Someone tried to run a second instance, we should focus our window.
			for ( const thisArg of argv ) {
				if ( thisArg === '--start-game' ) { funcLib.gameLauncher() }
				else if ( thisArg.startsWith('--start-game-with') ) {
					funcLib.gameSet.change(thisArg.split('=')[1]).then(() => {
						funcLib.gameLauncher()
					})
				}
			}
			if ( serveIPC.windowLib.isValid('main') ) {
				if ( serveIPC.windowLib.win.main.isMinimized() || !serveIPC.windowLib.win.main.isVisible() ) { serveIPC.windowLib.win.main.show() }
				serveIPC.windowLib.win.main.focus()
			}
		})


		const mainWindowCreateStartedAt = performance.now()
		serveIPC.windowLib.createMainWindow(() => {
			logPerformanceDuration('Main window startup callback', mainWindowCreateStartedAt)

			if ( serveIPC.storeSet.has('modFolders') ) {
				serveIPC.modFolders   = new Set(serveIPC.storeSet.get('modFolders'))
				funcLib.general.toggleFolderDirty()
				setTimeout(() => {
					serveIPC.log.info('performance', 'Starting delayed startup mod folder scan')
					if ( serveIPC.isFirstRun ) { openWizard() }
					processModFolders()
				}, 1500)
			}

			serveIPC.interval.gamePoll = setInterval(() => { funcLib.general.pollGame() }, 15e3)

		})
		serveIPC.windowLib.win.main.on('close', guardMainWindowClose)

		serveIPC.log.on('logAdded', (level, item) => { serveIPC.windowLib.sendToValidWindow('gamelog', 'debug:item', level, item) })

		app.on('quit',     () => {
			flushUpdateMetadataCache()
			if ( serveIPC.windowLib.tray ) { serveIPC.windowLib.tray.destroy() }
			if ( serveIPC.watch.log ) { serveIPC.watch.log.close() }
		})
	}
})

app.on('window-all-closed', () => {	if (process.platform !== 'darwin') { app.quit() } })

