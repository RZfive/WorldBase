import type { ImageLibraryItem, StudioMediaAsset } from './contracts/image-studio-types.js'

export type MediaLibraryFilter = 'all' | StudioMediaAsset['kind']

/** Last location of the full asset browser in this studio session. */
export interface AssetBrowserPosition {
  folder: string | null
  kind: MediaLibraryFilter
  query: string
  scrollTop: number
}

export interface MediaLibraryFolderCard {
  name: string
  count: number
  covers: string[]
}

function folderKey (asset: { folder?: string }): string | null {
  return asset.folder?.trim() || null
}

function groupByFolder<Asset extends { folder?: string }> (assets: Asset[]): Map<string | null, Asset[]> {
  const groups = new Map<string | null, Asset[]>()
  for (const asset of assets) {
    const key = folderKey(asset)
    const group = groups.get(key)
    if (group) group.push(asset)
    else groups.set(key, [asset])
  }
  return groups
}

export function buildMediaLibraryIndex (
  entries: ImageLibraryItem[],
  media: StudioMediaAsset[],
  folderNames: string[],
  kind: MediaLibraryFilter
) {
  const matchingEntries = kind === 'all' || kind === 'image' ? entries : []
  const matchingMedia = kind === 'all' ? media : media.filter(asset => asset.kind === kind)
  const entriesByFolder = groupByFolder(matchingEntries)
  const mediaByFolder = groupByFolder(matchingMedia)
  const allFolderNames = [...new Set([
    ...folderNames.map(name => name.trim()),
    ...entries.map(folderKey),
    ...media.map(folderKey)
  ].filter((name): name is string => Boolean(name)))].sort((first, second) => first.localeCompare(second))
  const folderCards = allFolderNames.flatMap<MediaLibraryFolderCard>(name => {
    const images = entriesByFolder.get(name) ?? []
    const assets = mediaByFolder.get(name) ?? []
    const count = images.length + assets.length
    if (kind !== 'all' && count === 0) return []
    const covers = images.slice(0, 4).map(entry => entry.thumbUrl)
    for (const asset of assets) {
      if (covers.length === 4) break
      if (asset.kind === 'image') covers.push(asset.src)
    }
    return [{ name, count, covers }]
  })
  return { matchingEntries, matchingMedia, entriesByFolder, mediaByFolder, folderCards, allFolderNames }
}
