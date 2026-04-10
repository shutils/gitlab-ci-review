# gitlab-ci-review

GitHub Copilot SDK を使った GitLab マージリクエスト (MR) のコードレビュー自動化ツールです。  
MR の差分を解析し、懸念点があれば GitLab の差分スレッド（インラインコメント）として自動投稿します。

## 動作の仕組み

```
ツール実行
  ├─ GitLab API で MR の差分・バージョン情報を取得
  ├─ GitHub Copilot SDK でレビューセッションを開始
  │    └─ リポジトリのソースコードも参照してコンテキストを把握
  └─ 懸念点ごとに GitLab Discussions API でインラインスレッドを作成
```

Copilot は以下の観点でレビューします。

| 観点 | 例 |
|------|----|
| セキュリティ | SQLインジェクション、認証不備、機密情報の露出 |
| 正確性 | ロジックバグ、未処理の例外、入力バリデーション漏れ |
| 信頼性 | エラーハンドリング漏れ、リソースリーク |
| パフォーマンス | N+1 クエリ、ホットパスでの無駄な処理 |
| 保守性 | 複雑すぎるロジック、デッドコード |
| 破壊的変更 | API シグネチャ変更、DB スキーマ変更 |

---

## 前提条件

| 必要なもの | 説明 |
|----------|------|
| GitHub Copilot サブスクリプション | GitHub Copilot Business / Enterprise が必要 |
| GitHub Personal Access Token | `copilot` スコープを持つトークン（または Copilot アクセス付き GitHub Token）|
| GitLab Access Token | MR へのコメント権限を持つ Personal/Project Access Token |
| Docker | コンテナイメージのビルドに必要（Docker 実行時） |

---

## セットアップ

### 1. コンテナイメージのビルド

```bash
docker build -t gitlab-ci-review:latest .
```

### 2. 環境変数の設定

以下の環境変数を設定してください。

| 変数名 | 必須 | デフォルト | 説明 |
|--------|------|----------|------|
| `GITHUB_TOKEN` | ✅ | — | Copilot SDK の認証トークン |
| `GITLAB_TOKEN` | ✅ | — | GitLab API トークン |
| `GITLAB_PROJECT_ID` | ✅ | — | GitLab プロジェクト ID（数値またはURL エンコード済みパス） |
| `GITLAB_MR_IID` | ✅ | — | レビュー対象のマージリクエスト IID |
| `GITLAB_URL` | | `https://gitlab.com` | GitLab インスタンスの URL |
| `GITLAB_PROJECT_PATH` | | — | プロジェクトパス（例: `namespace/project`）。`REPOSITORY_URL` 未設定時のクローンに使用 |
| `REPOSITORY_URL` | | — | 認証付きクローン URL。省略時は `GITLAB_URL` + `GITLAB_PROJECT_PATH` から生成 |
| `PROJECT_DIR` | | — | クローン済みリポジトリのローカルパス。省略時は自動クローン |
| `REVIEW_MODEL` | | `gpt-5-mini` | 使用する Copilot モデル名 |
| `REVIEW_LANG` | | `English` | レビューコメントの言語（例: `Japanese`, `English`） |

---

## 使い方

### Docker で実行

```bash
docker run --rm \
  -e GITHUB_TOKEN=github_pat_xxxx \
  -e GITLAB_TOKEN=glpat-xxxx \
  -e GITLAB_URL=https://gitlab.com \
  -e GITLAB_PROJECT_ID=12345 \
  -e GITLAB_MR_IID=42 \
  -e GITLAB_PROJECT_PATH=namespace/project \
  -e REVIEW_LANG=Japanese \
  gitlab-ci-review:latest
```

### ローカルで実行

```bash
# 依存関係のインストール
npm ci

# TypeScript のコンパイル
npm run build

# 必要な環境変数を設定して実行
export GITHUB_TOKEN=github_pat_xxxx
export GITLAB_TOKEN=glpat-xxxx
export GITLAB_URL=https://gitlab.com
export GITLAB_PROJECT_ID=12345
export GITLAB_MR_IID=42
export GITLAB_PROJECT_PATH=namespace/project
export REVIEW_LANG=Japanese

node dist/index.js
```

開発時は `tsx` でトランスパイルなしに実行できます。

```bash
npm run dev
```

---

## カスタマイズ

### モデルの変更

`REVIEW_MODEL` 環境変数で使用モデルを切り替えられます。

copilot-sdk でサポートされているモデルの一覧は以下のコマンドで確認できます。

```bash
npm run check-available-models
```

---

## 動作確認

ツールが正常に動作すると、MR の差分ビューに以下のようなインラインコメントが投稿されます。

- 懸念点がある行にスレッドが作成される
- レビュー最後にサマリーコメントが MR コメント欄に投稿される
- 懸念点がない場合はサマリーのみ投稿される
