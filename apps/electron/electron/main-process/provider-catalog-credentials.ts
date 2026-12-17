import { safeStorage } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

export interface ProviderCatalogCredentials {
  accessKeyId: string
  secretAccessKey: string
}

export class ProviderCatalogCredentialStore {
  private readonly filePath: string

  constructor (userDataPath: string) {
    this.filePath = path.join(userDataPath, 'provider-catalog-credentials.json')
  }

  get (providerId: string): ProviderCatalogCredentials | undefined {
    const encrypted = this.read()[providerId]
    if (!encrypted) return undefined
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('Secure storage is unavailable; provider catalog credentials cannot be read.')
    }
    try {
      const plaintext = safeStorage.decryptString(Buffer.from(encrypted, 'base64'))
      const credentials = JSON.parse(plaintext) as Partial<ProviderCatalogCredentials>
      if (typeof credentials.accessKeyId !== 'string' || typeof credentials.secretAccessKey !== 'string') return undefined
      return { accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey }
    } catch {
      throw new Error('Saved provider catalog credentials could not be decrypted.')
    }
  }

  save (providerId: string, credentials: ProviderCatalogCredentials): void {
    const accessKeyId = credentials.accessKeyId.trim()
    const secretAccessKey = credentials.secretAccessKey.trim()
    if (!providerId.trim() || !accessKeyId || !secretAccessKey) {
      throw new Error('Both Access Key ID and Secret Access Key are required.')
    }
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('Secure storage is unavailable; provider catalog credentials were not saved.')
    }

    const encrypted = safeStorage.encryptString(JSON.stringify({ accessKeyId, secretAccessKey })).toString('base64')
    const entries = this.read()
    entries[providerId] = encrypted
    this.write(entries)
  }

  has (providerId: string): boolean {
    return Boolean(this.read()[providerId])
  }

  remove (providerId: string): void {
    const entries = this.read()
    if (!entries[providerId]) return
    delete entries[providerId]
    this.write(entries)
  }

  private write (entries: Record<string, string>): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const temporaryPath = `${this.filePath}.${process.pid}.tmp`
    try {
      fs.writeFileSync(temporaryPath, JSON.stringify(entries), { mode: 0o600 })
      fs.renameSync(temporaryPath, this.filePath)
    } finally {
      if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath)
    }
  }

  private read (): Record<string, string> {
    try {
      const value = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
      return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw new Error('Saved provider catalog credentials could not be read.')
    }
  }
}
