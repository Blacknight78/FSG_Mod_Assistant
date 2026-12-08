/*  _______           __ _______               __         __   
   |   |   |.-----.--|  |   _   |.-----.-----.|__|.-----.|  |_ 
   |       ||  _  |  _  |       ||__ --|__ --||  ||__ --||   _|
   |__|_|__||_____|_____|___|___||_____|_____||__||_____||____|
   (c) 2022-present FSG Modding.  MIT License. */
/* eslint-disable sort-keys */

// preload file.  all windows.

const {contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('taskCompletion', {
	play : (result) => {
		ipcRenderer.send('task:completedSound', result)
	},
})

const pageName = window.location.pathname.split('/').pop().replace('.html', '').replace(/\d\d/, '')

const pageAPI = {
	'basegame' : {
		functions : {
			context     : ()             => ipcRenderer.send('context:cutCopyPaste'),
			openFolder  : (folder)       => ipcRenderer.send('basegame:folder', folder),
			sendBase    : (pageObject)   => ipcRenderer.send('dispatch:basegame', pageObject),
			sendCompare : (compareArray) => ipcRenderer.send('dispatch:compare', compareArray),
		},
		validAsync : new Set(['basegame:setPage']),
	},
	'compare' : {
		functions : {
			get     : ()    => ipcRenderer.invoke('compare:get'),
			clear   : ()    => ipcRenderer.invoke('compare:clear'),
			remove  : (key) => ipcRenderer.invoke('compare:remove', key),
		},
		validAsync : new Set(['settings:sourceChanged']),
	},
	'debug' : {
		functions : {
			all     : () => ipcRenderer.invoke('debug:all'),
			context : () => ipcRenderer.send('context:copy'),
			openPerformanceLog : () => ipcRenderer.invoke('settings:openPerformanceLog'),
			performanceSummary : () => ipcRenderer.invoke('settings:performanceSummary'),
		},
		validAsync : new Set(['debug:item']),
	},
	'detail' : {
		functions : {
			collectName  : (key) => ipcRenderer.invoke('collect:name', key),
			downloadApplySelected : (downloads) => ipcRenderer.invoke('update:downloadApplySelected', downloads),
			getBinds   : ()    => ipcRenderer.invoke('collect:bindConflict'),
			getGitHub  : (url) => ipcRenderer.invoke('settings:site:githubLatest', url),
			getMalware : ()    => ipcRenderer.invoke('collect:malware'),
			getMod     : (key) => ipcRenderer.invoke('detail:getMod', key),
			getModHub  : (modHubID) => ipcRenderer.invoke('settings:site:modHubLatest', modHubID),
			getSourceInfo : (url) => ipcRenderer.invoke('settings:site:sourceInfo', url),
			hasRollbackBackup : (update) => ipcRenderer.invoke('update:hasRollbackBackup', update),
			rollbackEntries : (update) => ipcRenderer.invoke('update:rollbackEntries', update),
			rollbackEntry : (entry) => ipcRenderer.invoke('update:rollbackEntry', entry),
			rollbackLatest : (update) => ipcRenderer.invoke('update:rollbackLatest', update),

			sendBase    : (pageObject)   => ipcRenderer.send('dispatch:basegame', pageObject),
			sendCompare : (compareArray) => ipcRenderer.send('dispatch:compare', compareArray),
		},
		validAsync : new Set(['settings:sourceChanged', 'update:rollbackProgress']),
	},
	'find' : {
		functions : {
			all          : ()        => ipcRenderer.invoke('collect:all'),
			inputContext : ()        => ipcRenderer.send('context:cutCopyPaste'),
			modContext   : (data)    => ipcRenderer.send('context:find', data),
			select       : (id, txt) => ipcRenderer.send('select:withText', id, txt),
		},
		validAsync : new Set(['find:filterText']),
	},
	'gamelog' : {
		functions : {
			auto         : () => ipcRenderer.invoke('gamelog:auto'),
			filename     : () => ipcRenderer.invoke('gamelog:getFile'),
			get          : () => ipcRenderer.invoke('gamelog:get'),
			inputContext : () => ipcRenderer.send('context:cutCopyPaste'),
			logContext   : () => ipcRenderer.send('context:copy'),
			openFolder   : () => ipcRenderer.send('gamelog:folder'),
			pickFile     : () => ipcRenderer.invoke('gamelog:open'),
		},
		validAsync : new Set(),
	},
	'history' : {
		functions : {
			all           : () => ipcRenderer.invoke('history:all'),
			clear         : () => ipcRenderer.invoke('history:clear'),
			collections   : () => ipcRenderer.invoke('backups:collections'),
			context       : () => ipcRenderer.send('context:copy'),
			dispatchModManagement : () => ipcRenderer.send('dispatch:mod_management'),
			dispatchUpdate : () => ipcRenderer.send('dispatch:update'),
			recentChanges : (payload) => ipcRenderer.invoke('backups:recentChanges', payload),
			rollbackEntry : (entry) => ipcRenderer.invoke('history:rollbackEntry', entry),
		},
		validAsync : new Set(['history:mode', 'update:rollbackProgress']),
	},
	'importjson' : {
		functions : {
			cancelDownload : ()                  => { ipcRenderer.send('file:downloadCancel') },
			doDownload     : (CKey, uri, unpack) => { ipcRenderer.send('importjson:download', CKey, uri, unpack) },
			doReload       : ()                  => { ipcRenderer.send('folders:reload') },
			setFolder      : ()                  => { ipcRenderer.send('folders:add', true) },
			setNote        : (CKey, key, value)  => ipcRenderer.invoke('settings:collection:set', CKey, key, value),
		},
		validAsync : new Set([
			'loading:current',
			'loading:download',
			'loading:hide',
			'loading:noCount',
			'loading:show',
			'loading:titles',
			'loading:total',
			'importjson:data',
			'importjson:folder',
		]),
	},
	'input' : {
		functions : {
			copyBindings    : (s, d) => ipcRenderer.invoke('input:copy', s, d),
			deleteBindings  : (s)    => ipcRenderer.invoke('input:delete', s),
			listBindings    : ()     => ipcRenderer.invoke('input:list'),
			loadBindings    : (s)    => ipcRenderer.invoke('input:load', s),
			restoreBindings : (s, v) => ipcRenderer.invoke('input:restore', s, v),
		},
		validAsync : new Set([]),
	},
	'keybind_review' : {
		functions : {
			getReport : (collectKey) => ipcRenderer.invoke('keybind:collectionReport', collectKey),
			setIntentional : (payload) => ipcRenderer.invoke('keybind:setIntentional', payload),
			previewEdit : (payload) => ipcRenderer.invoke('keybind:previewEdit', payload),
			saveEdit : (payload) => ipcRenderer.invoke('keybind:saveEdit', payload),
		},
		validAsync : new Set(['keybind:collection']),
	},
	'modhub_downloader' : {
		functions : {
			cancel : () => ipcRenderer.invoke('modhub-downloader:cancel'),
			size : (ids) => ipcRenderer.invoke('modhub-downloader:size', ids),
			concurrency : (limit) => ipcRenderer.invoke('modhub-downloader:concurrency', limit),
			download : (payload) => ipcRenderer.invoke('modhub-downloader:download', payload),
			reports : () => ipcRenderer.invoke('modhub-downloader:reports'),
			scan : (gameVersion) => ipcRenderer.invoke('modhub-downloader:scan', gameVersion),
			review : (text) => ipcRenderer.invoke('modhub-downloader:review', text),
		},
		validAsync : new Set(['modhub-downloader:progress', 'modhub-downloader:closeBlocked']),
	},
	'main' : {
		functions : {
			dispatch        : (win) => {
				const knownWindows = new Set([
					'about', 'basegame', 'changelog', 'compare', 'debug', 'discover',
					'backups', 'find', 'game', 'gamelog', 'help', 'history', 'input', 'keybind_review', 'modhub_downloader',
					'manifest', 'notes', 'recent_changes',
					'resolve', 'savemanage', 'savetrack',
					'update', 'update_candidates', 'version', 'wizard',
					'vault', 'vault_update',
				])
				if ( knownWindows.has(win) ) {
					ipcRenderer.send(`dispatch:${win}`)
				}
			},
			dispatchKeybindReview : (collectKey) => { ipcRenderer.send('dispatch:keybind_review', collectKey) },
			dispatchDetail : (id)                => { ipcRenderer.send('dispatch:detail', id) },
			dispatchLog    : (file)              => { ipcRenderer.send('dispatch:gamelog', file) },
			dispatchNotes  : (CKey)              => { ipcRenderer.send('dispatch:notes', CKey) },
			dispatchSave   : (CKey, file = null) => { ipcRenderer.send('dispatch:save', CKey, file) },
	
			cancelDownload    : () => { ipcRenderer.send('file:downloadCancel') },
			closeApplicationAnyway : () => ipcRenderer.invoke('app:closeAnyway'),
			confirmResponse : (payload) => ipcRenderer.invoke('app:confirmResponse', payload),
			findAll           : () => ipcRenderer.invoke('collect:all'),
			findInputContext  : () => ipcRenderer.send('context:cutCopyPaste'),
			findModContext    : (data) => ipcRenderer.send('context:find', data),
			findSelect        : (id, txt) => ipcRenderer.send('select:withText', id, txt),
			getGitHub         : (url) => ipcRenderer.invoke('settings:site:githubLatest', url),
			modVersionAvailability : (modIDs) => ipcRenderer.invoke('main:modVersionAvailability', modIDs),
			rollbackChoices   : (modID) => ipcRenderer.invoke('main:rollbackChoices', modID),
			restoreRollbackChoice : (update) => ipcRenderer.invoke('main:restoreRollbackChoice', update),
			openReleasePage   : () => { ipcRenderer.send('main:openReleasePage') },
			performance       : (message) => { ipcRenderer.send('debug:log', 'info', 'performance', message) },
			startFarmSim      : () => { ipcRenderer.send('dispatch:game') },
			updateApplication : () => { ipcRenderer.send('main:runUpdateInstall') },
			updateState       : () => ipcRenderer.invoke('state:all'),
			userActivity      : (reason) => { ipcRenderer.send('main:userActivity', reason) },
	
			contextCol   : (CKey)         => { ipcRenderer.send('context:collection', CKey) },
			contextInput : ()             => ipcRenderer.send('context:cutCopyPaste'),
			contextMod   : (mod, select ) => { ipcRenderer.send('context:mod', mod, select ) },
			
			cache : {
				clean   : () => { ipcRenderer.send('cache:clean') },
				clear   : () => { ipcRenderer.send('cache:clear') },
				detail  : () => { ipcRenderer.send('cache:detail') },
				malware : () => { ipcRenderer.send('cache:malware') },
			},
			
			drag : {
				out : (modID)  => { ipcRenderer.send('main:dragOut', modID ) },
			},

			gameLog : {
				scanCollection : (collectionKey) => ipcRenderer.invoke('gamelog:scanCollection', { collectionKey }),
			},

			files : {
				disableSelected : (modIDs, operationId = null) => ipcRenderer.invoke('files:disableSelected', { modIDs, operationId }),
				disabledList    : (collectionKey) => ipcRenderer.invoke('files:disabledList', { collectionKey }),
				drop        : (files)      => ipcRenderer.invoke('files:drop', Object.values(files).map((x) => webUtils.getPathForFile(x)) ),
				exportZIP   : (MKey_s)     => { ipcRenderer.send('file:exportZIP', MKey_s) },
				list        : (mode, mods) => ipcRenderer.invoke('files:list', mode, mods),
				listFavs    : ()           => ipcRenderer.invoke('files:list:favs'),
				openExplore : (MKey_s)     => { ipcRenderer.send('files:openExplore', MKey_s) },
				openExtSite : (MKey_s)     => { ipcRenderer.send('files:openExtSite', MKey_s) },
				openModHub  : (MKey_s)     => { ipcRenderer.send('files:openModHub', MKey_s) },
				process     : ( object, operationId = null ) => ipcRenderer.invoke('file:operation', { operationId, operations : object }),
				restoreDisabled : (collectionKey, fileNames, operationId = null) => ipcRenderer.invoke('files:restoreDisabled', { collectionKey, fileNames, operationId }),
			},
	
			folder : {
				active   : (CKey)   => ipcRenderer.invoke('folders:activate', CKey),
				add      : ()       => { ipcRenderer.send('folders:add') },
				alpha    : ()       => { ipcRenderer.send('folders:alpha') },
				download : (CKey)   => { ipcRenderer.send('file:download', CKey) },
				drop     : (folder) => { ipcRenderer.send('folders:addDrop', webUtils.getPathForFile(folder)) },
				edit     : ()       => { ipcRenderer.send('folders:edit') },
				export   : (CKey)   => { ipcRenderer.send('file:exportCSV', CKey ) },
				inactive : ()       => ipcRenderer.invoke('folders:active', null),
				open     : (CKey)   => { ipcRenderer.send('folders:open', CKey) },
				reload   : ()       => { ipcRenderer.send('folders:reload') },
				remove   : (CKey)   => { ipcRenderer.send('folders:remove', CKey) },
				set      : (f, t)   => { ipcRenderer.send('folders:set', f, t) },
			},
		},
		validAsync : new Set([
			'files:deleteTrigger',
			'files:batchStatus',
			'files:operation',
			'loading:current',
			'loading:download',
			'loading:hide',
			'loading:noCount',
			'loading:show',
			'loading:titles',
			'loading:total',
			'app:closeBlocked',
			'app:confirmRequest',
			'app:notice',
			'mods:list',
			'update:rollbackProgress',
			'mods:site',
			'select:list',
			'select:withText',
			'status:all',
		]),
	},
	'mini' : {
		functions : {
			dispatchLog  : ()     => { ipcRenderer.send('dispatch:gamelog', null) },
			setActive    : (CKey) => ipcRenderer.invoke('folders:activate', CKey),
			startFarmSim : ()     => { ipcRenderer.send('dispatch:game') },
			togglePin    : ()     => { ipcRenderer.send('mini:togglePin') },
			updateState  : () => ipcRenderer.invoke('state:all'),
		},
		validAsync : new Set(['mods:list', 'status:all']),
	},
	'notes' : {
		functions : {
			active       : ()    => ipcRenderer.invoke('settings:activeCollection'),
			collectName  : (key) => ipcRenderer.invoke('collect:name', key),
			get          : (key) => ipcRenderer.invoke('settings:collection:get', key),
			getSetting   : (key) => ipcRenderer.invoke('settings:get', key),
			inputContext : ()    => ipcRenderer.send('context:cutCopyPaste'),
			last         : ()    => ipcRenderer.invoke('settings:lastGame'),
			verList      : ()    => ipcRenderer.invoke('settings:verList'),

			set          : (collect, key, value) => ipcRenderer.invoke('settings:collection:set', collect, key, value),
		},
		validAsync : new Set(['settings:collection:id']),
	},
	'resolve' : {
		functions : {
			fileOp : ( object ) => ipcRenderer.invoke('file:operation', object),
			get    : ( key )    => ipcRenderer.invoke('collect:resolveList', key),
		},
		validAsync : new Set(['resolve:shortname']),
	},
	'savegame' : {
		functions : {
			cacheDetails   : (content) => ipcRenderer.send('save:cacheGameSave', content),
			drop : {
				folder : (path)  => { ipcRenderer.send('save:drop', 'folder', webUtils.getPathForFile(path))},
				file   : (path)  => { ipcRenderer.send('save:drop', 'zip', webUtils.getPathForFile(path))},
			},
			open : {
				folder     : ()      => { ipcRenderer.send('save:folder')},
				hub        : (hubID) => { ipcRenderer.send('files:openModHubID', parseInt(hubID, 10) ) },
				file       : ()      => { ipcRenderer.send('save:file')},
			},
			selectInMain   : (list)  => { ipcRenderer.send('select:listInMain', list)},
		},
		validAsync : new Set(['save:collectName', 'save:saveInfo']),
	},
	'savemanage' : {
		functions : {
			compare     : (path, collectKey) => { ipcRenderer.send('savemanage:compare', path, collectKey) },
			delete      : (path)             => { ipcRenderer.send('savemanage:delete', path) },
			export      : (path)             => { ipcRenderer.send('savemanage:export', path) },
			import      : (path, slot)       => { ipcRenderer.send('savemanage:import', path, slot) },
			importLoad  : ()                 => { ipcRenderer.send('savemanage:getImport') },
			restore     : (path, slot)       => { ipcRenderer.send('savemanage:restore', path, slot) },
		},
		validAsync : new Set(['savemanage:info', 'savemanage:import']),
	},
	'savetrack' : {
		functions : {
			openFolder     : ()      => { ipcRenderer.send('savetrack:folder')},
		},
		validAsync : new Set(['savetrack:results']),
	},
	'setup' : {
		functions : {
			addFolder : ( folder, version ) => { ipcRenderer.send('folders:addDirect', folder, version) },
			moveVaultFolder : () => ipcRenderer.invoke('wizard:moveVaultFolder'),
			openSetupPath : (targetPath) => ipcRenderer.invoke('settings:openSetupPath', targetPath),
			scanGames : () => ipcRenderer.invoke('wizard:scanGames'),
			useDefaultVaultFolder : () => ipcRenderer.invoke('wizard:useDefaultVaultFolder'),
			update    : () => ipcRenderer.invoke('wizard:update'),
		},
		validAsync : new Set(['mods:list', 'setup:vaultProgress']),
	},
	'update' : {
		functions : {
			dispatchModManagement : () => ipcRenderer.send('dispatch:mod_management'),
			downloadApplySelected : (downloads) => ipcRenderer.invoke('update:downloadApplySelected', downloads),
			get              : ()    => ipcRenderer.invoke('update:list'),
			getGitHub        : (url, force = false) => ipcRenderer.invoke('settings:site:githubLatest', url, force),
			getItch          : (url, modName, force = false) => ipcRenderer.invoke('update:itchLatest', url, modName, force),
			getModHub        : (modHubID, force = false) => ipcRenderer.invoke('settings:site:modHubLatest', modHubID, force),
			getSourceInfo    : (url) => ipcRenderer.invoke('settings:site:sourceInfo', url),
			hasRollbackBackup : (update) => ipcRenderer.invoke('update:hasRollbackBackup', update),
			openURL          : (url) => ipcRenderer.send('win:openURL', url),
			rollbackEntries  : (update) => ipcRenderer.invoke('update:rollbackEntries', update),
			rollbackEntry    : (entry) => ipcRenderer.invoke('update:rollbackEntry', entry),
			vaultAvailability : (updates) => ipcRenderer.invoke('update:vaultAvailability', updates),
		},
		validAsync : new Set(['mods:list', 'update:applyProgress']),
	},
	'discover' : {
		functions : {
			cancelDownload : () => ipcRenderer.send('discover:cancelDownload'),
			downloadZIP : (url, uploadIds = null) => ipcRenderer.invoke('discover:downloadZIP', url, uploadIds),
			fileInfo : (url) => ipcRenderer.invoke('discover:fileInfo', url),
			importZIP : (url) => ipcRenderer.invoke('discover:importZIP', url),
			list : (refresh = false) => ipcRenderer.invoke('discover:list', refresh),
			openProject : (url) => ipcRenderer.send('discover:openProject', url),
		},
		validAsync : new Set(['settings:sourceChanged', 'discover:downloadProgress']),
	},
	'vault_update' : {
		functions : {
			dispatchModManagement : () => ipcRenderer.send('dispatch:mod_management'),
			downloadToVaultSelected : (downloads) => ipcRenderer.invoke('vault:updateDownloadSelected', downloads),
			prepareCollectionsForUpdateScan : () => ipcRenderer.invoke('vault:prepareCollectionsForUpdateScan'),
			getGitHub : (url, force = false) => ipcRenderer.invoke('settings:site:githubLatest', url, force),
			getItch : (url, modName, force = false) => ipcRenderer.invoke('update:itchLatest', url, modName, force),
			getModHub : (modHubID, force = false) => ipcRenderer.invoke('settings:site:modHubLatest', modHubID, force),
			getModHubCatalogue : (modHubIDs) => ipcRenderer.invoke('vault:updateModHubCatalogue', modHubIDs),
			getSourceInfo : (url) => ipcRenderer.invoke('settings:site:sourceInfo', url),
			getVault : () => ipcRenderer.invoke('vault:all'),
			logPerformance : (payload) => ipcRenderer.invoke('vault:updateCheckPerformance', payload),
			openDetail : (payload) => ipcRenderer.invoke('vault:openDetail', payload),
			openURL : (url) => ipcRenderer.send('win:openURL', url),
			saveTags : (payload) => ipcRenderer.invoke('vault:saveTags', payload),
			saveSourceURL : (payload) => ipcRenderer.invoke('vault:updateSourceURL', payload),
			updateScanMetadata : (payload) => ipcRenderer.invoke('vault:updateScanMetadata', payload),
		},
		validAsync : new Set(['settings:sourceChanged', 'vault:updateTaskProgress']),
	},
	'manifest' : {
		functions : {
			collectionManifestCollections : () => ipcRenderer.invoke('manifest:collections'),
			disconnectGoogleDrive : () => ipcRenderer.invoke('manifest:driveDisconnect'),
			dispatchModManagement : () => ipcRenderer.send('dispatch:mod_management'),
			exportCollectionManifest : (payload) => ipcRenderer.invoke('manifest:export', payload),
			googleDriveStatus : () => ipcRenderer.invoke('manifest:driveStatus'),
			importCollectionManifestClipboard : () => ipcRenderer.invoke('manifest:importClipboard'),
			importCollectionManifestFile : () => ipcRenderer.invoke('manifest:importFile'),
			importCollectionManifestText : (rawText) => ipcRenderer.invoke('manifest:importText', rawText),
			installCollectionManifest : (payload) => ipcRenderer.invoke('manifest:install', payload),
			linkGoogleDrive : () => ipcRenderer.invoke('manifest:driveLink'),
			openGoogleDriveInEdge : (url) => ipcRenderer.invoke('manifest:driveOpenEdge', url),
			openURL          : (url) => ipcRenderer.send('win:openURL', url),
		},
		validAsync : new Set(['manifest:driveAuthURL', 'manifest:driveDeviceCode']),
	},
	'backups' : {
		functions : {
			collections    : () => ipcRenderer.invoke('backups:collections'),
			compare        : (payload) => ipcRenderer.invoke('backups:compare', payload),
			create         : (payload) => ipcRenderer.invoke('backups:create', payload),
			deleteOldManifests : (payload) => ipcRenderer.invoke('backups:deleteOldManifests', payload),
			disableRecentMods : (payload) => ipcRenderer.invoke('backups:disableRecentMods', payload),
			dispatchModManagement : () => ipcRenderer.send('dispatch:mod_management'),
			dispatchUpdate : () => ipcRenderer.send('dispatch:update'),
			list           : () => ipcRenderer.invoke('backups:list'),
			previewOldManifests : (payload) => ipcRenderer.invoke('backups:previewOldManifests', payload),
			recentChanges  : (payload) => ipcRenderer.invoke('backups:recentChanges', payload),
			restore        : (payload) => ipcRenderer.invoke('backups:restore', payload),
		},
		validAsync : new Set(),
	},
	'recent_changes' : {
		functions : {
			collections       : () => ipcRenderer.invoke('backups:collections'),
			disableRecentMods : (payload) => ipcRenderer.invoke('backups:disableRecentMods', payload),
			dispatchModManagement : () => ipcRenderer.send('dispatch:mod_management'),
			dispatchUpdate    : () => ipcRenderer.send('dispatch:update'),
			recentChanges     : (payload) => ipcRenderer.invoke('backups:recentChanges', payload),
		},
		validAsync : new Set(),
	},
	'vault' : {
		functions : {
			all        : (payload = {}) => ipcRenderer.invoke('vault:all', payload),
			backupWithoutAutomaticSource : () => ipcRenderer.invoke('vault:backupWithoutAutomaticSource'),
			cleanupUnused : (payload) => ipcRenderer.invoke('vault:cleanupUnused', payload),
			collections : () => ipcRenderer.invoke('vault:collections'),
			context    : (payload) => ipcRenderer.send('context:vault', payload),
			copyBatchToCollection : (payload) => ipcRenderer.invoke('vault:copyBatchToCollection', payload),
			copyPreview : (payload) => ipcRenderer.invoke('vault:copyPreview', payload),
			copyToCollection : (payload) => ipcRenderer.invoke('vault:copyToCollection', payload),
			dispatchModManagement : () => ipcRenderer.send('dispatch:mod_management'),
			dispatchUpdate : () => ipcRenderer.send('dispatch:update'),
			exportRecoveryManifest : () => ipcRenderer.invoke('vault:exportRecoveryManifest'),
			finishDeferredCopyScan : (payload) => ipcRenderer.invoke('vault:finishDeferredCopyScan', payload),
			importCollections : () => ipcRenderer.invoke('vault:importCollections'),
			importFolder : (payload) => ipcRenderer.invoke('vault:importFolder', payload),
			importLinks : (text) => ipcRenderer.invoke('vault:importLinks', text),
			importRecoveryManifest : () => ipcRenderer.invoke('vault:importRecoveryManifest'),
			importRun : (selected) => ipcRenderer.invoke('vault:importRun', selected),
			importCancel : () => ipcRenderer.invoke('vault:importCancel'),
			moveFolder : () => ipcRenderer.invoke('vault:moveFolder'),
			openDetail : (payload) => ipcRenderer.invoke('vault:openDetail', payload),
			openFolder : () => ipcRenderer.invoke('vault:openFolder'),
			refreshModHub : () => ipcRenderer.invoke('vault:refreshModHub'),
			cancelRefreshModHub : () => ipcRenderer.send('vault:cancelRefreshModHub'),
			saveNote   : (payload) => ipcRenderer.invoke('vault:saveNote', payload),
			saveTags   : (payload) => ipcRenderer.invoke('vault:saveTags', payload),
			setBusy    : (busy) => ipcRenderer.send('vault:setBusy', busy === true),
			setKeepPinned : (payload) => ipcRenderer.invoke('vault:setKeepPinned', payload),
			setRetentionCount : (payload) => ipcRenderer.invoke('vault:setRetentionCount', payload),
			textContext : () => ipcRenderer.send('context:copy'),
			userActivity : (reason) => { ipcRenderer.send('main:userActivity', reason) },
			wipeForTesting : () => ipcRenderer.invoke('vault:wipeForTesting'),
		},
		validAsync : new Set(['vault:closeBlocked', 'vault:contextResult', 'vault:progress', 'vault:refresh', 'vault:importProgress']),
	},
	'version' : {
		functions : {
			get     : ()    => ipcRenderer.invoke('collect:all'),
			resolve : (key) => ipcRenderer.send('dispatch:resolve', key),
		},
		validAsync : new Set(),
	},
}

if ( typeof pageAPI[pageName] !== 'undefined' ) {
	contextBridge.exposeInMainWorld(
		`${pageName}_IPC`, {
			...pageAPI[pageName].functions,

			receive   : ( channel, func ) => {
				if ( pageAPI[pageName].validAsync.has( channel ) ) {
					ipcRenderer.on( channel, ( _, ...args ) => func( ...args ))
				}
			},
		}
	)
}

if ( pageName === 'gamelog' ) {
	contextBridge.exposeInMainWorld('debug_IPC', {
		all : () => ipcRenderer.invoke('debug:all'),
		context : () => ipcRenderer.send('context:copy'),
		openPerformanceLog : () => ipcRenderer.invoke('settings:openPerformanceLog'),
		performanceSummary : () => ipcRenderer.invoke('settings:performanceSummary'),
		receive : (channel, func) => {
			if ( channel === 'debug:item' || channel === 'logs:view' ) {
				ipcRenderer.on(channel, (_, ...args) => func(...args))
			}
		},
	})
}

contextBridge.exposeInMainWorld(
	'log', {
		debug   : (...args) => ipcRenderer.send('debug:log', 'debug', `render-${pageName}`, ...args),
		error   : (...args) => ipcRenderer.send('debug:log', 'danger', `render-${pageName}`, ...args),
		log     : (...args) => ipcRenderer.send('debug:log', 'info', `render-${pageName}`, ...args),
		warning : (...args) => ipcRenderer.send('debug:log', 'warning', `render-${pageName}`, ...args),
	}
)

contextBridge.exposeInMainWorld(
	'i18n', {
		get  : (key, ver)  => ipcRenderer.invoke('i18n:get', key, ver),
		lang : (nv = null) => ipcRenderer.invoke('i18n:lang', nv),
		list : ()          => ipcRenderer.invoke('i18n:langList'),

		receive   : ( channel, func ) => {
			const validChannels = new Set([
				'i18n:refresh',
			])
		
			if ( validChannels.has( channel ) ) {
				ipcRenderer.on( channel, ( _, ...args ) => func( ...args ))
			}
		},
	}
)

contextBridge.exposeInMainWorld(
	'settings', {
		clearVer    : (ver)      => ipcRenderer.invoke('settings:clear', ver),
		dev         : ()         => ipcRenderer.invoke('settings:dev'),
		get         : (key)      => ipcRenderer.invoke('settings:get', key),
		set         : (k, v)     => ipcRenderer.invoke('settings:set', k, v),
		setGamePath : (ver = 25) => { ipcRenderer.send('settings:gamePath', ver) },
		setPrefFile : (ver = 25) => { ipcRenderer.send('settings:prefFile', ver) },
		site        : (k, v)     => ipcRenderer.invoke('settings:site', k, v),
		theme       : ()         => ipcRenderer.invoke('settings:theme'),
		themeChange : (k)        => { ipcRenderer.send('settings:themeChange', k) },
		themeList   : ()         => ipcRenderer.invoke('settings:themeList'),
		units       : ()         => ipcRenderer.invoke('settings:units'),
		winReset    : ()         => { ipcRenderer.send('settings:resetWindows') },

		receive   : ( channel, func ) => {
			const validChannels = new Set([
				'settings:invalidate',
			])
		
			if ( validChannels.has( channel ) ) {
				ipcRenderer.on( channel, ( _, ...args ) => func( ...args ))
			}
		},
	}
)

contextBridge.exposeInMainWorld(
	'operations', {
		clip    : (value) => { ipcRenderer.send('win:clipboard', value)},
		close   : ()      => { ipcRenderer.send('win:close') },
		dispatch : (win) => {
			const knownWindows = new Set([
				'backups',
				'basegame',
				'discover',
				'gamelog',
				'input',
				'manifest',
				'mod_management',
				'recent_changes',
				'savemanage',
				'savetrack',
				'update_candidates',
				'vault',
				'vault_update',
			])
			if ( knownWindows.has(win) ) {
				ipcRenderer.send(`dispatch:${win}`)
			}
		},
		url     : (url)   => { ipcRenderer.send('win:openURL', url)},

		receive : ( channel, func ) => {
			const validChannels = new Set([
				'win:updateFontSize',
				'win:updateTheme',
				'win:forceRefresh',

				'select:all',
				'select:none',
				'select:invert',
			])
		
			if ( validChannels.has( channel ) ) {
				ipcRenderer.on( channel, ( _, ...args ) => func( ...args ))
			}
		},
	}
)
