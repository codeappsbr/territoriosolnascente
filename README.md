# Mapas de Território — sincronizado e publicável

Versão web do mapa de quadras visitadas com **sincronização em tempo real** entre todos os dispositivos que abrirem o mesmo link. Usa o mesmo esquema do sistema de sucateamento.

A aplicação escolhe a fonte de dados nesta ordem:

1. **Cloud Firestore (Firebase)** — recomendado; funciona no Firebase Hosting e no GitHub Pages.
2. **Servidor Python/SQLite local** — funciona na rede local ou em um host com Python.
3. **Armazenamento local do navegador** — abre `index.html` direto, sem sincronizar.

O selo no topo mostra qual modo está ativo: `Sincronizado`, `Atualizado às HH:MM:SS`, `Sem conexão` ou `Modo local`.

---

## O que o app faz

- 2 territórios / 17 quadras vindas dos KML (`dados.js`).
- Status: 🟢 Pendente, 🟡 Em andamento, 🔵 Concluída e 🔴 Revisitar.
- Responsável, data da visita e observações por quadra.
- Barra de cobertura (% de quadras concluídas).
- Busca por nome e filtro por status.
- Visão geral de todos os territórios (protegida por senha).
- Reset de um território (protegido por senha de ADM).
- Atualização automática quando qualquer pessoa altera uma quadra.

> A senha `admin123` está no cliente (`app.js`) e serve apenas para evitar cliques acidentais. Quem tiver acesso ao Firestore também pode escrever diretamente. Veja a seção de segurança abaixo.

---

## Publicar com Firebase (recomendado)

### 1. Habilitar o Firestore no projeto

Você pode **reaproveitar o projeto** `mapa-territorio-5166c` (onde estava o Realtime Database) ou criar um projeto novo.

1. Acesse o [Firebase Console](https://console.firebase.google.com/) e abra o projeto.
2. Em **Build > Firestore Database**, clique em **Criar banco de dados** (modo de produção ou teste — depois ajuste as regras).
3. Em **Configurações do projeto > Seus apps > App web**, crie um app web e copie os valores de `firebaseConfig`.

> O antigo Realtime Database e o polling de 8 segundos foram substituídos por Firestore + `onSnapshot`. Não é necessário configurar regras do RTDB.

### 2. Preencher `firebase-config.js`

Substitua os `COLOQUE_AQUI` pelos valores copiados:

```js
window.FIREBASE_CONFIG = {
  apiKey: "AIzaSy...",
  authDomain: "mapa-territorio-5166c.firebaseapp.com",
  projectId: "mapa-territorio-5166c",
  storageBucket: "mapa-territorio-5166c.appspot.com",
  messagingSenderId: "123456789",
  appId: "1:123456789:web:abc123"
};
```

> A `apiKey` de um app web **não é segredo**. O que protege os dados são as regras do Firestore.

### 3. Publicar as regras

O `firestore.rules` vem aberto para leitura e escrita, para facilitar os testes:

```powershell
npm install -g firebase-tools
firebase login
firebase use SEU-PROJECT-ID
firebase deploy --only firestore:rules
```

Depois de validar, ative o **Firebase Authentication** e restrinja as escritas:

```js
allow read: if true;
allow write: if request.auth != null;
```

### 4. Publicar no Firebase Hosting

```powershell
firebase deploy --only hosting
```

O `firebase.json` exclui `server.py`, o banco SQLite, o README e os arquivos Python do upload.

---

## Publicar no GitHub Pages

O repositório já contém `.github/workflows/deploy.yml`. Basta:

1. Fazer push para `main` ou `master` com `firebase-config.js` preenchido.
2. Em **Settings > Pages > Build and deployment**, escolher **GitHub Actions** como *Source*.
3. O workflow publica `index.html`, `style.css`, `app.js`, `dados.js`, `firebase-config.js` e `.nojekyll`.

> Se o repositório já estiver configurado para publicar direto da branch, troque para **GitHub Actions**. Sem isso, o workflow não roda.

---

## Rodar local com o servidor Python

Sem Firebase configurado (ou para testar na rede local):

```powershell
python server.py
```

Ou dê um duplo clique em `iniciar.bat`.

- Neste computador: `http://localhost:8766`
- Outros dispositivos da rede: `http://<IP-DO-COMPUTADOR>:8766`

O servidor usa só a biblioteca padrão do Python e cria `mapa-territorio.db` com as 17 quadras pendentes na primeira execução. Se o Windows perguntar, libere a porta 8766 no Firewall. Para hospedar em Python na nuvem, defina a porta com a variável de ambiente `PORT`.

> Abrir `index.html` diretamente também funciona, mas os dados ficam apenas no banco local daquele navegador (`Modo local`).

---

## Como funciona a sincronização

- **Firestore:** uma coleção `quadras` com um documento por quadra. O ID do documento é o nome da quadra (ex.: `T01-Q1`) e os campos são `nome`, `territorio`, `status`, `responsavel`, `data`, `obs` e `updatedAt`. Um listener `onSnapshot` atualiza todas as telas abertas instantaneamente.
- **Servidor Python:** os mesmos campos ficam no SQLite; as alterações são avisadas por **SSE** (`/api/events`). O selo mostra o horário da última atualização e o cliente reconecta automaticamente.
- **Modo local:** os dados ficam em `localStorage` daquele navegador.

Na primeira vez em que o Firestore é acessado, as 17 quadras são criadas como pendentes (controle em `meta/mapa`). O reset de um território apenas volta esses documentos ao estado inicial — os IDs são preservados para histórico/auditoria.

Os dados que estavam no antigo Realtime Database **não são migrados automaticamente**. Se houver visitas já registradas lá e você quiser aproveitá-las, me avise para acrescentar uma rotina de importação.

---

## Arquivos

| Arquivo | Descrição |
|---|---|
| `index.html` | Estrutura da interface (com selo de sincronização) |
| `style.css` | Cores, layout do mapa e estilos do selo |
| `dados.js` | Geometria das 17 quadras dos dois territórios |
| `app.js` | Lógica do mapa, cliente Firestore/API e fallback local |
| `firebase-config.js` | Configuração do app web do Firebase (preencher antes de publicar) |
| `firestore.rules` | Regras de acesso do Firestore |
| `firebase.json` | Configuração do Firebase Hosting |
| `.github/workflows/deploy.yml` | Deploy automático no GitHub Pages |
| `server.py` | Servidor com API REST, SQLite e SSE (fallback) |
| `iniciar.bat` | Atalho para iniciar o servidor Python |
| `mapa-territorio.db` | Banco SQLite local (criado automaticamente) |
| `README.md` | Este arquivo |
