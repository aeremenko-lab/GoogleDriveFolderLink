# Google Drive Folder Link

An Obsidian plugin that lets you attach a Google Drive folder to a note via fuzzy search. Search across configured root folders in My Drive and Shared Drives, and access linked folders with one click from the note's properties pane.

![Google Drive Folder Link Plugin for Obsidian](./docs/project.jpg)

## Features

- Fuzzy search across Google Drive folders within configured root folders
- Supports both My Drive and Shared Drives
- Folder association stored in note frontmatter
- Clickable link in the Properties pane to open the folder in your browser
- Command palette and context menu integration

## Setup

### 1. Create Google Cloud OAuth Credentials

This plugin requires each user to create their own Google Cloud OAuth credentials.

1. Go to the [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project (or select an existing one)
3. Enable the **Google Drive API**:
   - Navigate to **APIs & Services > Library**
   - Search for "Google Drive API" and click **Enable**
4. Configure the **OAuth consent screen** (you must do this before creating credentials):
   - Navigate to **APIs & Services > OAuth consent screen**
   - **If you are using a Google Workspace account:** Select **Internal** as the app type. This makes the app available to users within your organization without further review.
   - **If you are using a personal Gmail account:** Select **External** as the app type. The app will be created in "Testing" mode. You must add your own Gmail address as a test user under **OAuth consent screen > Test users** so that you can authorize the app. This avoids needing to go through Google's verification process.
   - Fill in the required fields (App name, User support email, Developer contact email). The values are only for your own reference.
   - On the **Data access** (or **Scopes**) screen, click **Add or Remove Scopes**, search for `Google Drive API`, and select `.../auth/drive.readonly` ("See and download all your Google Drive files"). Click **Update** to confirm, then save.
   - Complete the remaining steps and save.
5. Create OAuth 2.0 credentials:
   - Navigate to **APIs & Services > Credentials**
   - Click **Create Credentials > OAuth client ID**
   - Application type: **Desktop app**
   - Give it a name (e.g., "Obsidian Drive Link")
   - Click **Create**
6. Copy the **Client ID** and **Client Secret**

### 2. Configure the Plugin

1. Install and enable the plugin in Obsidian
2. Open **Settings > Google Drive Folder Link**
3. Install the 1Password CLI in `C:\Program Files\1Password CLI\op.exe` or the standard per-user WinGet package location and enable its desktop app integration. Sign in to the desktop app.
4. In `VPS_secrets`, create a dedicated **API Credential** item for this vault with fields `client_id` and `client_secret` containing the Google credentials. Do not put unrelated secrets or passkeys in this item. Enter the 1Password account, vault and item IDs in plugin settings.
5. Click **Connect** and authorize access in your browser. The plugin stores the refresh token in that item; access tokens stay in memory.
6. Add one or more root folders to search within using **Add root folder**.

Existing users must select the dedicated item and explicitly click **Migrate to 1Password**. Migration checks the saved token by refreshing it with Google before removing plaintext settings. A failed migration leaves the legacy record in place for retry; signing out removes it instead. No plaintext backup is created.

The plugin loads credentials once per connected session. Locking 1Password afterward does not erase credentials already in plugin memory or interrupt normal Google token renewals. Disconnect or unloading clears that memory; a later session may ask for desktop approval again. Disconnect removes the stored refresh token but does not revoke Google's grant. Write and readback operations may require additional approval prompts. `drive.readonly` allows Google file read/download access across the account; configured roots only filter searches.

### 3. Usage

- **Attach a folder:** Open a note, then use the command palette ("Attach Google Drive folder...") or right-click the file and select "Attach Google Drive folder..."
- **Open an attached folder:** Click the link in the Properties pane, use the command palette ("Open attached Google Drive folder"), or right-click the file
- **Remove a link:** Delete the `googleDriveFolderId` and `googleDriveFolderName` properties from the note

## Development

```bash
npm install
npm run dev
```

### Reconnecting Google Drive

Google may expire refresh tokens for an OAuth consent screen in External/Testing mode after seven days when using the Drive scope. See [Google’s token expiration policy](https://developers.google.com/identity/protocols/oauth2#expiration). Use **Reconnect** in plugin settings to authorize again; existing roots and attached links are retained. For temporary connection problems, use **Retry**. If 1Password cannot load the dedicated item, unlock it and check access before retrying. Legacy credentials require the explicit **Migrate to 1Password** action; if Google rejects the old authorization, connect again after resolving the migration.
