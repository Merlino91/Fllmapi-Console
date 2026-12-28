# FLLMAPI Console & Fallback Controller ⚡

Console di controllo Web, monitoraggio SQLite, **REST Admin Bridge** e motore di **Smart Fallback** per [FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi).

---

## 🎯 Funzionalità Principali

### Le 5 Schede della Dashboard
1. **Quote & Analytics** — Utilizzo token e richieste, pool di quota per provider/modello, pianificazione dei reset, previsione quote (via REST Admin se connessa) e controllo della **cache RAM live**.
2. **Sync Limiti** — Inventario dei modelli attivi (e spenti/ritirati per provider) con relativi limiti (`rpmLimit`, `rpdLimit`, `tpmLimit`, `tpdLimit`, `contextWindow`, `supportsTools`, `supportsVision`), flusso **Propose → Review → Apply**, salvataggio degli URL di documentazione per provider (`provider-sources.json`) e **ripristino (reset) degli override verso `catalogDefaults`**. Include inoltre:
   - **Modelli & Discovery** (`POST /api/admin/providers/discover-models`): incrocia i modelli locali (attivi, spenti e tombstoned) con la lista live del provider (`/models`, OpenAI-compat/Gemini/Cohere o endpoint custom via REST Admin), evidenziando per primi i modelli spenti ancora presenti live e i modelli non registrati. Supporta anche la sincronizzazione catalogo (`POST /api/admin/catalog/sync`).
   - **Aggiungi modello personalizzato** (`POST /api/admin/models`): form guidato per registrare nuovi modelli built-in o custom (associando la `keyId` endpoint) direttamente in FreeLLMAPI tramite REST Admin.
3. **Regole Fallback** — Editor live di `fallback-config.json` per controllare comportamento di attesa, retry, blocco provider e controllo preventivo TPM.
4. **Cooldown & Log** — Monitoraggio in tempo reale di chiavi in cooldown, log recenti dal database SQLite, **sonda manuale delle quote dagli header HTTP** (`poll`) e **test / riattivazione di modelli spenti**.
5. **Benchmarks** — Abbinamento dei modelli locali con snapshot benchmark esterni (cache TTL 24h in `benchmarks-cache.json`) e aggiornamento manuale su richiesta.

### REST Admin Bridge
Quando `FREELLMAPI_ADMIN_URL` (o `FREELLMAPI_URL`) è configurata e si effettua il login con le credenziali FreeLLMAPI, la Console mantiene il token admin **esclusivamente lato server** (mai esposto al browser) e abilita:
- **Propose → Review → Apply**: `POST /api/admin/limits/propose` raccoglie proposte (API pubbliche di OpenRouter/SambaNova, URL documentazione salvati, testo incollato manualmente o `web_search` MCP) e, solo dopo revisione esplicita, applica le modifiche tramite `PATCH /api/admin/models/:id`.
- **Reset override verso `catalogDefaults`**: calcola i campi ripristinabili (`resettableFields`) confrontando `model_overrides` / `overrides_json` con i valori predefiniti del catalogo (`catalogDefaults`).
- **Cache RAM live**: lettura statistiche (`GET /api/admin/cache/stats`), abilitazione/disabilitazione (`PUT /api/admin/cache/config`) e svuotamento (`DELETE /api/admin/cache`).
- **Sonda quote header**: `POST /api/admin/quota/:keyId/poll` (proxy verso `/api/health/quota/:keyId` di FreeLLMAPI).
- **Test e riattivazione modelli spenti**: `POST /api/admin/models/:id/test` e `PATCH /api/admin/models/:id` con `{ "enabled": true }`.

> In assenza di `FREELLMAPI_ADMIN_URL` (o con accesso tramite `CONSOLE_PASSWORD`), la Console opera in **modalità sola lettura SQLite**.

---

## 🧠 Smart Fallback (`patch/fallback-loop.js`)

Il patch `fallback-loop.js` legge dinamicamente `fallback-config.json` (con campi e limiti validati da `POST /api/config`):

- **In-Place Wait & Retry (RPM/TPM)** (`waitAndRetryRpm`, `maxWaitSeconds` 1–60 default `15`, `jitterMs` 0–2000 default `250`, `maxInPlaceWaits` 1–10 default `3`): su errore `429` temporaneo non di quota esaurita, attende e ritenta sulla stessa chiave per preservare il prompt caching.
- **Rotazione selettiva & backoff** (`rotateOnlyOnDailyQuota`, `fallbackBackoffSeconds` 1–30 default `5`): regola quando ruotare chiave o attendere prima del fallback.
- **Strict Single-Provider Lock** (`strictSingleProvider`): impedisce al router di spostarsi su un provider diverso da quello iniziale.
- **Blocco preventivo TPM HTTP 413** (`preFlightTpmCheck`): esegue un **controllo pre-flight** confrontando i token stimati della richiesta con il `tpm_limit` configurato per il modello nel database; se la stima supera il limite, blocca la richiesta **prima** dell'invio al provider restituendo HTTP `413` (non esegue compressione dinamica del contesto).

---

## ⚙️ Variabili d'Ambiente

Tutte le variabili seguenti sono verificate in `server.js`:

| Variabile | Default | Descrizione |
| :--- | :--- | :--- |
| `PORT` | `3002` | Porta HTTP su cui ascolta la Console. |
| `FALLBACK_CONFIG_PATH` | `./fallback-config.json` | Percorso del file JSON condiviso con il motore Smart Fallback. (All'avvio copia anche `patch/fallback-loop.js` nella stessa directory.) |
| `DB_PATH` | `./freellmapi.db` | Percorso del database SQLite di FreeLLMAPI. Se non trovato, `findActiveDbPath()` cerca automaticamente `freeapi.db` e `freellmapi.db` nei percorsi standard (es. `/app/server/data/freeapi.db`). |
| `FREELLMAPI_ADMIN_URL` *(fallback: `FREELLMAPI_URL`)* | *(vuoto)* | URL interno di FreeLLMAPI (es. `http://freellmapi:3001`) per abilitare il REST Admin Bridge. |
| `CONSOLE_PASSWORD` | *(nessuna)* | Opzionale. Password master di fallback per il login in modalità sola lettura SQLite (non autentica la REST Admin). |
| `SESSION_SECRET` *(fallback: `ENCRYPTION_KEY`)* | *casuale a ogni avvio* | Opzionale ma consigliata in produzione. Segreto HMAC per firmare i token di sessione (7 giorni). Se omessa e senza `ENCRYPTION_KEY`, le sessioni si invalidano ad ogni riavvio. |
| `ENCRYPTION_KEY` | *(vuoto)* | Consigliata in produzione per la **discovery live `/models` dei provider built-in**. Chiave hex da 64 caratteri usata per decifrare le chiavi API in SQLite (in sola lettura). Se assente o non valida, la Console ripiega automaticamente su `SESSION_SECRET` se quest'ultima è una stringa hex da 64 caratteri (in sviluppo, anche sul file `.encryption-key` nella cartella di `DB_PATH`). |
| `BENCHMARKS_CACHE_PATH` | `<dir di FALLBACK_CONFIG_PATH>/benchmarks-cache.json` | Percorso del file cache snapshot per la scheda `Benchmarks` (TTL 24h). |
| `PROVIDER_SOURCES_PATH` | `<dir di FALLBACK_CONFIG_PATH>/provider-sources.json` | Percorso del file JSON con gli URL di documentazione salvati per provider nella scheda `Sync Limiti`. |

> **Sicurezza:** non committare mai credenziali, `SESSION_SECRET`, `CONSOLE_PASSWORD`, `ENCRYPTION_KEY` o API key nel repository. Gestiscili esclusivamente tramite variabili d'ambiente / secret del tuo orchestratore (es. Dokploy).

---

## 📦 Configurazione Docker Compose (Dokploy)

L'immagine utilizza `node:22-alpine` e avvia il server con `node --experimental-sqlite server.js`.

```yaml
services:
  # 1. FreeLLMAPI (Proxy Ufficiale)
  freellmapi:
    image: ghcr.io/tashfeenahmed/freellmapi:latest
    container_name: freellmapi
    restart: unless-stopped
    environment:
      - NODE_ENV=production
      - PORT=3001
      - ENCRYPTION_KEY=${ENCRYPTION_KEY}
      - FALLBACK_CONFIG_PATH=/config/fallback-config.json
    volumes:
      - freellmapi-data:/app/server/data
      - freellmapi-config:/config
      # Smart Fallback: dopo aver generato/sincronizzato fallback-loop.js, montalo in FreeLLMAPI:
      # - /percorso/host/config/fallback-loop.js:/app/server/dist/lib/fallback-loop.js:ro
    networks:
      - dokploy-network

  # 2. FLLMAPI Console
  freellmapi-console:
    build:
      context: https://github.com/TUO-UTENTE/fllmapi-console.git#main
    container_name: freellmapi-console
    restart: unless-stopped
    environment:
      - PORT=3002
      - FALLBACK_CONFIG_PATH=/config/fallback-config.json
      - DB_PATH=/app/server/data/freeapi.db
      - FREELLMAPI_ADMIN_URL=http://freellmapi:3001
      - SESSION_SECRET=${SESSION_SECRET}
      # Opzionale (solo modalità sola lettura SQLite):
      # - CONSOLE_PASSWORD=${CONSOLE_PASSWORD}
    volumes:
      - freellmapi-config:/config
      # NON usare :ro se il database SQLite è in modalità WAL (vedi nota sotto)
      - freellmapi-data:/app/server/data
    networks:
      - dokploy-network

volumes:
  freellmapi-data:
    name: freellmapi_data
  freellmapi-config:
    name: freellmapi_config

networks:
  dokploy-network:
    external: true
```

### Montare `fallback-loop.js` in FreeLLMAPI
All'avvio, `server.js` copia automaticamente `patch/fallback-loop.js` nella directory di `FALLBACK_CONFIG_PATH` (es. `/config/fallback-loop.js`). Per attivare lo **Smart Fallback** dentro il container `freellmapi`, monta quel file (o la copia locale `patch/fallback-loop.js`) su:

```yaml
- /percorso/host/fallback-loop.js:/app/server/dist/lib/fallback-loop.js:ro
```

> **Nota SQLite WAL vs volume `:ro`:** `server.js` apre sempre il database SQLite con `{ readOnly: true, readonly: true }`, quindi la Console non scrive mai nel DB. Tuttavia, quando FreeLLMAPI usa SQLite in modalità **WAL**, la lettura può richiedere l'accesso/coordinamento con i file sidecar (`-wal` e `-shm`) nella stessa directory. Montare il volume `freellmapi-data` **senza `:ro`** evita errori di apertura/lock su filesystem di sola lettura.

### Mappatura Domini su Dokploy
- **API FreeLLMAPI:** `api.tuodominio.com` → servizio `freellmapi`, porta `3001`
- **Dashboard Console:** `console.tuodominio.com` → servizio `freellmapi-console`, porta `3002`

---

## 🧪 Test e Comandi Locali

Dalla cartella `FLLMAPI Console`:

```bash
# Test unitari/funzionali (node test/console.test.mjs)
npm test

# Su Windows PowerShell
npm.cmd test

# Test live benchmarks (opzionale, richiede rete)
npm run test:live

# Rigenera patch/fallback-loop.js (richiede devDependency esbuild)
npm run build:patch
```

---

## 📄 Licenza

Rilasciato sotto licenza [MIT](LICENSE).
