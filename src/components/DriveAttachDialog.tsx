import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, FileText, Loader2, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  listConsultantDriveFiles,
  readConsultantDriveFile,
  type ConsultantDriveFile,
} from '@/services/consultantService'
import { ConnectorButton } from '@/components/skip/ConnectorButton'
import { listConnectors } from '@/lib/skipConnectors'

/** Anexo de PDF escolhido no Google Drive, já com o texto extraído no backend. */
export interface DriveAttachment {
  fileId: string
  fileName: string
  markdown: string
  truncated: boolean
}

interface DriveAttachDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onAttached: (attachment: DriveAttachment) => void
}

const COMPACT_CONNECT_CLASS =
  '[&>button]:h-8 [&>button]:px-3 [&>button]:text-xs [&>button]:rounded-full [&>button]:border-slate-200 [&>button]:bg-white [&>button]:text-slate-600 [&>button]:max-w-[240px] [&>button]:truncate [&>button]:shadow-2xs [&_a]:text-xs [&_p]:text-xs'

const formatSize = (size: string) => {
  const bytes = Number(size)
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
  return Math.max(1, Math.round(bytes / 1024)) + ' KB'
}

/**
 * Diálogo "Anexar do Drive": lista PDFs do Google Drive do usuário (busca em
 * TODO o Drive), deixa escolher um e lê o texto pela rota /drive/read (mesmo
 * pipeline dos anexos diretos). Apenas PDFs com camada de texto — imagens do
 * Drive não são lidas.
 */
export function DriveAttachDialog({ open, onOpenChange, onAttached }: DriveAttachDialogProps) {
  const [search, setSearch] = useState('')
  const [files, setFiles] = useState<ConsultantDriveFile[]>([])
  const [loading, setLoading] = useState(false)
  const [readingId, setReadingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [driveStatus, setDriveStatus] = useState<string | null>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const refreshDriveStatus = useCallback(() => {
    listConnectors()
      .then((all) => {
        setDriveStatus(all.find((c) => c.toolkit === 'googledrive')?.status ?? null)
      })
      .catch(() => {
        setDriveStatus(null)
      })
  }, [])

  const loadFiles = useCallback(async (term: string) => {
    setLoading(true)
    setError(null)
    try {
      const list = await listConsultantDriveFiles(term || undefined)
      setFiles(list)
    } catch (err: unknown) {
      const errObj = err as Error
      setError(errObj.message || 'Não foi possível listar os arquivos do Drive.')
      setFiles([])
    } finally {
      setLoading(false)
    }
  }, [])

  // Recarrega ao abrir e a cada busca (com debounce simples).
  useEffect(() => {
    if (!open) return
    refreshDriveStatus()
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      loadFiles(search)
    }, 350)
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [open, search, loadFiles, refreshDriveStatus])

  const handleAttach = async (file: ConsultantDriveFile) => {
    setReadingId(file.id)
    setError(null)
    try {
      const read = await readConsultantDriveFile(file.id, file.name)
      onAttached({
        fileId: read.file_id,
        fileName: read.file_name,
        markdown: read.markdown,
        truncated: read.truncated,
      })
      onOpenChange(false)
    } catch (err: unknown) {
      const errObj = err as Error
      setError(errObj.message || 'Não foi possível ler o PDF do Drive.')
      refreshDriveStatus()
    } finally {
      setReadingId(null)
    }
  }

  const notConnected = driveStatus !== null && driveStatus !== 'connected'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-slate-900">Anexar PDF do Google Drive</DialogTitle>
          <DialogDescription className="text-slate-500">
            Busque um PDF no seu Drive e anexe à mensagem. Apenas PDFs com camada de texto são lidos
            — imagens do Drive não são interpretadas pelo consultor.
          </DialogDescription>
        </DialogHeader>

        {notConnected ? (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4 text-center">
            <p className="text-xs text-slate-600">
              Conecte sua conta do Google Drive para anexar arquivos.
            </p>
            <ConnectorButton
              toolkit="googledrive"
              name="Google Drive"
              className={COMPACT_CONNECT_CLASS}
            />
          </div>
        ) : (
          <>
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar PDF por nome no Drive..."
                aria-label="Buscar PDF no Google Drive"
                className="pl-9 text-sm"
              />
            </div>

            <div className="max-h-72 overflow-y-auto rounded-xl border border-slate-200">
              {loading ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Buscando no Drive...
                </div>
              ) : files.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">
                  Nenhum PDF encontrado{search ? ' para esta busca' : ''}.
                </div>
              ) : (
                <ul className="divide-y divide-slate-100">
                  {files.map((f) => {
                    const isReading = readingId === f.id
                    return (
                      <li key={f.id}>
                        <button
                          type="button"
                          onClick={() => handleAttach(f)}
                          disabled={readingId !== null}
                          className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-slate-50 transition-colors disabled:opacity-50"
                        >
                          <div className="h-9 w-9 rounded-lg bg-slate-100 flex items-center justify-center shrink-0">
                            <FileText className="h-4 w-4 text-red-500" />
                          </div>
                          <span className="flex-1 min-w-0">
                            <span className="block truncate text-xs font-medium text-slate-800">
                              {f.name || 'Sem nome'}
                            </span>
                            <span className="block text-[11px] text-slate-400">
                              {f.modifiedTime
                                ? new Date(f.modifiedTime).toLocaleDateString('pt-BR')
                                : ''}
                              {formatSize(f.size) ? ' · ' + formatSize(f.size) : ''}
                            </span>
                          </span>
                          {isReading && (
                            <Loader2 className="h-4 w-4 animate-spin text-blue-600 shrink-0" />
                          )}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => loadFiles(search)}
              disabled={loading}
              className="self-start text-xs text-slate-500"
            >
              Atualizar lista
            </Button>
          </>
        )}

        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 p-3 rounded-xl bg-red-50 text-red-700 text-xs border border-red-200"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
