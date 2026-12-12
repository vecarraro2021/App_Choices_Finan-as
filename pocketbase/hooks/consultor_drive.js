// pocketbase/hooks/consultor_drive.js
// Integração do "Meu Consultor" com o Google Drive do usuário logado (conector
// toolkit "googledrive", conta de CADA usuário — nunca a do builder).
//
// Endpoints:
//   GET  /backend/v1/consultor/drive/files — busca/lista arquivos em TODO o Drive
//   POST /backend/v1/consultor/drive/read  — baixa um PDF do Drive e extrai o texto
//          com o MESMO pipeline dos anexos diretos ($documents.toMarkdown — ver
//          hooks/convert_pdf.js e consultant_agent.js).
//
// O usuário conecta a própria conta pelo botão de conectar dentro do chat
// (/consultor). Toda chamada usa e.auth — nunca id vindo do corpo.
//
// IMPORTANTE (scoping do JSVM do PocketBase): callbacks de rota rodam em um pool
// de VM separado — constantes/funções de top-level NÃO são visíveis dentro deles.
// Toda constante e toda função auxiliar vive DENTRO do corpo de cada callback
// (duplicada nos dois, quando necessário).

routerAdd(
  'GET',
  '/backend/v1/consultor/drive/files',
  (e) => {
    // --- constantes e helpers (inline por causa do scoping do JSVM) ---
    const MAX_FILES = 50
    const MAX_PAGES = 3
    const PDF_MIME = 'application/pdf'
    // Slugs exatos das ações do toolkit googledrive.
    const TOOL_LIST = 'GOOGLEDRIVE_LIST_FILES'
    const TOOL_SEARCH = 'GOOGLEDRIVE_FIND_FILE'

    // A forma documentada da resposta do Composio varia por ação: aceitamos as
    // variantes conhecidas (array direto, {files}, {data:{files}}, {items}) e
    // tratamos forma inesperada como ERRO EXPLÍCITO — nunca como lista vazia.
    const extractFileList = (data) => {
      if (Array.isArray(data)) return data
      if (data && typeof data === 'object') {
        if (Array.isArray(data.files)) return data.files
        if (data.files && typeof data.files === 'object') {
          if (Array.isArray(data.files.files)) return data.files.files
          if (Array.isArray(data.files.items)) return data.files.items
        }
        if (Array.isArray(data.items)) return data.items
      }
      return null
    }

    const connectorErrorStatus = (r) => {
      const err = r && r.error
      if (err && typeof err === 'object') {
        if (typeof err.status === 'number' || typeof err.status === 'string') return err.status
      }
      const s = r ? r.status : undefined
      return typeof s !== 'undefined' ? s : null
    }

    const toDriveFile = (f) => {
      if (!f || typeof f !== 'object') return null
      const id = typeof f.id === 'string' ? f.id : ''
      if (!id) return null
      return {
        id: id,
        name: typeof f.name === 'string' ? f.name : '',
        mimeType: typeof f.mimeType === 'string' ? f.mimeType : '',
        modifiedTime: typeof f.modifiedTime === 'string' ? f.modifiedTime : '',
        size: typeof f.size === 'string' ? f.size : '',
        webViewLink: typeof f.webViewLink === 'string' ? f.webViewLink : '',
      }
    }

    const nextPageTokenOf = (data) => {
      if (!data || typeof data !== 'object') return ''
      if (typeof data.nextPageToken === 'string') return data.nextPageToken
      if (
        data.files &&
        typeof data.files === 'object' &&
        typeof data.files.nextPageToken === 'string'
      )
        return data.files.nextPageToken
      return ''
    }
    // --- fim dos helpers inline ---

    const userId = e.auth && e.auth.id ? e.auth.id : ''
    if (!userId) return e.unauthorizedError('auth required')

    try {
      const query = e.requestInfo().query || {}
      let search = typeof query.search === 'string' ? query.search.trim() : ''
      if (search.length > 200) search = search.slice(0, 200)

      // Busca em TODO o Drive (sem folder/pai específico). Com termo: PDFs cujo
      // nome contém o termo; sem termo: PDFs modificados recentemente (a escolha
      // no chat é sempre de PDF — os outros tipos não têm texto lido).
      const baseArgs = {
        pageSize: 25,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        fields: 'nextPageToken, files(id,name,mimeType,modifiedTime,size,webViewLink)',
      }
      let tool = TOOL_LIST
      if (search) {
        tool = TOOL_SEARCH
        baseArgs.q =
          "mimeType = '" + PDF_MIME + "' and name contains '" + search.replace(/'/g, "\\'") + "'"
      } else {
        baseArgs.q = "mimeType = '" + PDF_MIME + "'"
        baseArgs.orderBy = 'modifiedTime desc'
      }

      const collected = []
      let pageToken = ''
      let pages = 0

      while (pages < MAX_PAGES && collected.length < MAX_FILES) {
        const callArgs = Object.assign({}, baseArgs)
        if (pageToken) callArgs.pageToken = pageToken

        const r = $connectors.execute(e.auth, tool, callArgs)
        if (!r.successful) {
          const status = connectorErrorStatus(r)
          if (String(status) === '403') {
            return e.json(403, {
              error:
                'Google Drive não conectado ou sem permissão. Conecte sua conta no chat para continuar.',
            })
          }
          return e.json(502, {
            error: 'Não foi possível consultar o Google Drive agora. Tente novamente em instantes.',
          })
        }

        const files = extractFileList(r.data)
        if (files === null) {
          const shape =
            r.data && typeof r.data === 'object' ? Object.keys(r.data).join(',') : typeof r.data
          console.log('[consultor_drive] shape inesperado da listagem:', shape)
          return e.json(502, {
            error:
              'Resposta inesperada do Google Drive ao listar arquivos (chaves: ' +
              String(shape) +
              '). Tente novamente.',
          })
        }

        for (let i = 0; i < files.length && collected.length < MAX_FILES; i++) {
          const mapped = toDriveFile(files[i])
          if (mapped) collected.push(mapped)
        }

        pageToken = nextPageTokenOf(r.data)
        if (!pageToken) break
        pages += 1
      }

      return e.json(200, { files: collected, filtered: search ? 'pdf-search' : 'pdf' })
    } catch (err) {
      console.log('[consultor_drive] erro ao listar arquivos do Drive:', err)
      return e.json(502, {
        error: 'Falha ao consultar o Google Drive. Verifique a conexão e tente novamente.',
      })
    }
  },
  $apis.requireAuth(),
)

routerAdd(
  'POST',
  '/backend/v1/consultor/drive/read',
  (e) => {
    // --- constantes e helpers (inline por causa do scoping do JSVM) ---
    const MAX_PDF_CHARS = 60000 // mesmo limite dos anexos diretos
    // Slug exato da ação de download do toolkit googledrive.
    const TOOL_DOWNLOAD = 'GOOGLEDRIVE_DOWNLOAD_FILE'

    const connectorErrorStatus = (r) => {
      const err = r && r.error
      if (err && typeof err === 'object') {
        if (typeof err.status === 'number' || typeof err.status === 'string') return err.status
      }
      return typeof r?.status !== 'undefined' ? r.status : null
    }
    // --- fim dos helpers inline ---

    const userId = e.auth && e.auth.id ? e.auth.id : ''
    if (!userId) return e.unauthorizedError('auth required')

    try {
      const body = e.requestInfo().body || {}
      const fileId = typeof body.file_id === 'string' ? body.file_id.trim() : ''
      const fileName = typeof body.file_name === 'string' ? body.file_name.trim() : ''
      if (!fileId) return e.badRequestError('file_id é obrigatório')
      // file_id é id do Google (não do PocketBase): tamanho limitado por sanidade.
      if (fileId.length > 128) return e.badRequestError('file_id inválido')
      const safeName = (fileName || 'documento.pdf').replace(/[\r\n]/g, ' ').slice(0, 200)

      const r = $connectors.execute(e.auth, TOOL_DOWNLOAD, { fileId: fileId })
      if (!r.successful) {
        const status = connectorErrorStatus(r)
        const rawMsg = (r && r.error && (r.error.message || r.error.error)) || ''
        if (String(status) === '403') {
          return e.json(403, {
            error:
              'Google Drive não conectado ou sem permissão para este arquivo. Reconecte sua conta no chat.',
          })
        }
        if (String(status) === '404') {
          return e.json(404, { error: 'Arquivo não encontrado no seu Google Drive.' })
        }
        return e.json(502, {
          error:
            'Não foi possível baixar o arquivo do Google Drive. ' +
            (rawMsg ? String(rawMsg).slice(0, 150) : 'Tente novamente em instantes.'),
        })
      }

      // GOOGLEDRIVE_DOWNLOAD_FILE retorna o conteúdo em downloaded_file_content
      // (para PDF nativo: bytes originais em base64). A forma pode variar:
      // aceitamos o campo no topo ou em data.*; sem ele, ERRO explícito com as
      // chaves recebidas — nunca um "ok" vazio.
      const data = r.data
      let container = null
      if (data && typeof data === 'object') {
        if (data.downloaded_file_content !== undefined) container = data
        else if (
          data.data &&
          typeof data.data === 'object' &&
          data.data.downloaded_file_content !== undefined
        )
          container = data.data
      }
      const raw = container ? container.downloaded_file_content : undefined
      if (typeof raw !== 'string' || raw.length === 0) {
        const keys = data && typeof data === 'object' ? Object.keys(data).join(',') : typeof data
        console.log('[consultor_drive] shape inesperado do download:', keys)
        return e.json(502, {
          error:
            'Resposta inesperada do Google Drive ao baixar o arquivo (chaves: ' +
            String(keys) +
            '). Tente novamente.',
        })
      }

      // Reconstrói o PDF e converte com o MESMO pipeline dos anexos diretos
      // ($documents.toMarkdown — ver hooks/convert_pdf.js e consultant_agent.js).
      let markdown = ''
      let truncated = false
      try {
        const bin = $filesystem.fileFromBytes($base64Decode(raw), safeName)
        const converted = $documents.toMarkdown({ file: bin })
        markdown = (converted && converted.markdown) || ''
        truncated = Boolean(converted && converted.truncated)
      } catch (convErr) {
        const status = convErr && convErr.status
        console.log('[consultor_drive] erro na conversão do PDF do Drive:', convErr)
        if (String(status) === '422') {
          return e.json(422, {
            error:
              'Não foi possível extrair texto deste PDF (pode ser digitalizado, sem camada de texto, ou corrompido).',
          })
        }
        return e.json(502, {
          error: 'Não foi possível converter o PDF do Google Drive. Tente novamente.',
        })
      }

      const mdStr = (markdown || '').trim()
      if (mdStr.length === 0) {
        return e.json(422, {
          error:
            'O PDF do Drive não tem texto extraível (provavelmente digitalizado, sem camada de texto).',
        })
      }

      return e.json(200, {
        file_id: fileId,
        file_name: safeName,
        markdown: mdStr.slice(0, MAX_PDF_CHARS),
        truncated: truncated || mdStr.length > MAX_PDF_CHARS,
      })
    } catch (err) {
      console.log('[consultor_drive] erro ao ler arquivo do Drive:', err)
      return e.json(502, {
        error: 'Falha ao ler o arquivo do Google Drive. Tente novamente em instantes.',
      })
    }
  },
  $apis.requireAuth(),
)
