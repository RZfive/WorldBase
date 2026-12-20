export type DirectorAssetCategory = 'people' | 'vehicles' | 'buildings' | 'trees' | 'primitives' | 'props'

interface DirectorAssetDefinition {
  kind: string
  category: DirectorAssetCategory
  zh: string
  en: string
}

export const DIRECTOR_ASSETS = [
  { kind: 'person', category: 'people', zh: '人物', en: 'Person' },
  { kind: 'person-tall', category: 'people', zh: '高个人物', en: 'Tall person' },
  { kind: 'person-child', category: 'people', zh: '儿童', en: 'Child' },
  { kind: 'person-seated', category: 'people', zh: '坐姿人物', en: 'Seated person' },
  { kind: 'car', category: 'vehicles', zh: '轿车', en: 'Car' },
  { kind: 'van', category: 'vehicles', zh: '面包车', en: 'Van' },
  { kind: 'bus', category: 'vehicles', zh: '巴士', en: 'Bus' },
  { kind: 'bicycle', category: 'vehicles', zh: '自行车', en: 'Bicycle' },
  { kind: 'house', category: 'buildings', zh: '小屋', en: 'House' },
  { kind: 'building', category: 'buildings', zh: '建筑', en: 'Building' },
  { kind: 'store', category: 'buildings', zh: '店铺', en: 'Storefront' },
  { kind: 'tree', category: 'trees', zh: '阔叶树', en: 'Tree' },
  { kind: 'pine', category: 'trees', zh: '松树', en: 'Pine tree' },
  { kind: 'lamp', category: 'props', zh: '路灯', en: 'Street lamp' },
  { kind: 'bench', category: 'props', zh: '长椅', en: 'Bench' },
  { kind: 'box', category: 'primitives', zh: '方块', en: 'Box' },
  { kind: 'sphere', category: 'primitives', zh: '球体', en: 'Sphere' },
  { kind: 'cylinder', category: 'primitives', zh: '圆柱', en: 'Cylinder' },
] as const satisfies readonly DirectorAssetDefinition[]

export type DirectorAssetKind = typeof DIRECTOR_ASSETS[number]['kind']
export const DIRECTOR_ASSETS_BY_KIND = new Map(DIRECTOR_ASSETS.map(asset => [asset.kind, asset]))

export function directorAssetFloorOffset (kind: DirectorAssetKind): number {
  return kind === 'box' ? .7 : kind === 'sphere' ? .75 : kind === 'cylinder' ? .825 : 0
}

// The floor offset belongs to the asset root, including when a nested mesh
// was picked. Use its saved scale, independent of the insertion animation.
export function directorSnapHeight (
  asset: { kind: DirectorAssetKind; scale?: number },
  height: number,
  movement: 'horizontal' | 'vertical',
) {
  const floor = directorAssetFloorOffset(asset.kind) * (asset.scale ?? 1)
  return movement === 'horizontal' || height <= floor + .05 ? floor : height
}
