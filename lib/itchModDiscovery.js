const { XMLParser, XMLValidator } = require('fast-xml-parser')
const { itchProjectURL } = require('./itchUpdateCheck.js')

const FS25_FEED_URL = 'https://itch.io/game-mods/newest/released/tag-farming-simulator-25.xml'
const FEED_LIMIT = 2 * 1024 * 1024
const LIST_LIMIT = 500
const parser = new XMLParser({ parseTagValue : false, processEntities : true })

function feedItems(xml) {
	if ( /<!DOCTYPE|<!ENTITY/iu.test(xml) || XMLValidator.validate(xml) !== true ) {
		throw new Error('itch.io returned an invalid discovery feed.')
	}
	const channel = parser.parse(xml).rss?.channel
	if ( typeof channel !== 'object' || channel === null || Array.isArray(channel) ) {
		throw new Error('itch.io returned an unexpected discovery feed.')
	}
	if ( channel.item === undefined ) { return [] }
	return Array.isArray(channel.item) ? channel.item : [channel.item]
}

function parseItchDiscoveryFeed(xml) {
	return feedItems(xml).flatMap((item) => {
		const url = itchProjectURL(item?.link)
		const title = typeof item?.title === 'string' ? item.title.trim().slice(0, 240) : ''
		if ( url === null || title === '' ) { return [] }
		const creator = item['dc:creator'] ?? item.creator ?? item.author
		const published = Date.parse(item.pubDate)
		return [{
			creator   : typeof creator === 'string' && creator.trim() ? creator.trim().slice(0, 120) : new URL(url).hostname.split('.')[0],
			published : Number.isFinite(published) ? published : null,
			title,
			url,
		}]
	})
}

function mergeItchDiscoveryListings(previous, incoming) {
	const entries = new Map(previous.map((entry) => [entry.url, entry]))
	for ( const entry of incoming ) { entries.set(entry.url, entry) }
	return [...entries.values()]
		.sort((left, right) => (right.published ?? 0) - (left.published ?? 0) || left.title.localeCompare(right.title))
		.slice(0, LIST_LIMIT)
}

async function fetchItchDiscoveryFeed(request) {
	return request(FS25_FEED_URL, { redirect : 'error' }, async (response) => {
		if ( !response.ok || response.body === null ) {
			await response.body?.cancel()
			throw new Error(`itch.io feed returned HTTP ${response.status}.`)
		}
		const chunks = []
		let bytes = 0
		for await ( const chunk of response.body ) {
			bytes += chunk.length
			if ( bytes > FEED_LIMIT ) { throw new Error('The itch.io discovery feed exceeded its size limit.') }
			chunks.push(chunk)
		}
		return parseItchDiscoveryFeed(Buffer.concat(chunks).toString('utf8'))
	})
}

module.exports = { fetchItchDiscoveryFeed, mergeItchDiscoveryListings }
