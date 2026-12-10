# NRClipBuilder

[English](README.en.md)

Windows x64／Ubuntu 24.04以降のLinux x64向けの、鉄道GIS編集・NIMBY Railsエクスポート用デスクトップアプリです。

## 利用

配布版は[GitHub Releases](https://github.com/Ikumyon/NRClipBuilder/releases)のAssetsからダウンロードできます。Pythonのインストールは不要です。ZIP／tar.gzを展開し、フォルダー全体を保持してNRClipBuilderを起動してください。

Linuxでは配布版を起動すると、ユーザーのアプリメニューにNRClipBuilderが登録されます。展開したフォルダーを移動した場合は、移動先のNRClipBuilderを一度直接起動すると登録先が更新されます。

Linux配布版には同梱Qtに合わせてビルドしたFcitx 4／5の入力プラグインを含めます。日本語入力にはMint側でFcitxとMozcなどの入力エンジンが動作している必要があります。Rust側で`QT_IM_MODULE`の明示指定を優先し、未指定なら`XMODIFIERS`のFcitx／IBus指定に合わせて入力方式を選択します。`QT_IM_MODULES`も同じ値に揃え、競合する設定で別の入力方式が選ばれることを防ぎます。いずれも指定がなければQtの選択を維持します。

標高はマウスを地図上で止めると取得します。取得できない場合は、地図上の専用欄に座標とエラー内容を表示します。通信エラー、HTTPの失敗応答、5秒のタイムアウト、データ範囲外、不正な応答を区別し、BBox選択中も表示を維持します。

ライン描画中は、最後の頂点からラバーバンドの先端までの距離と勾配（‰）を表示します。クリック時に頂点の標高取得を開始し、マウスを600ms止めると先端と始点の標高から勾配を更新します。先端はスナップ位置を使います。取得中の勾配は「…」、距離が0の場合は「—」と表示します。

既存ノードにスナップしてクリックすると、その位置から延長・接続できます。描画途中の頂点はドラッグで移動でき、頂点上の右クリックでその頂点だけを削除します。地図上の右クリックは最後の頂点の取り消し、頂点がない状態では描画終了です。地図上の線にマウスを近づけると、始終点の標高、線に沿った距離、平均勾配、属性を表示します。

連続する橋・高架では、区間全体の両端の標高を距離に沿って補間します。カーソル位置では、推定線路高と直下の地面の標高差も表示します。地物に数値の `girder_depth_m` があれば、この差から桁下面までの深さを引いて推定桁下高を表示します。

NRC1変換は、ゲームの曲線モデルで形状を再構成し、地上距離の許容誤差・分岐接続・構造境界・最大間隔を守りながら不要なノードを削減します。同一R判定でも形状検査を省略しません。倍率適用前に誤差を検査し、最終ノード数が50,000を超えた場合は件数を表示して出力を中止します。上限に収めるために許容誤差を自動変更しません。

履歴は同名かつ同範囲の再出力で置き換えます。複数選択して削除でき、削除後はBBoxも解除します。追加した背景地図は「登録済み背景地図」から再追加できます。OSM取得はサーバー処理180秒・通信側240秒で、応答待ち中もキャンセルできます。

Linux版は通常、既定の描画方式で起動します。地図の起動中に描画プロセスが異常終了するか、30秒以内に起動確認が取れない場合だけ、ネイティブEGL（`QT_XCB_GL_INTEGRATION=xcb_egl`、`--use-gl=egl`）で再試行します。それでも失敗した場合は、`QTWEBENGINE_CHROMIUM_FLAGS="--disable-gpu" ./NRClipBuilder`と同じGPU無効化指定で最後の再試行を行います。方式の選択と再起動はRust側で制御し、設定は保存しません。通常終了・起動後の異常終了・描画以外の起動エラーでは再試行しません。GBM確保の警告が出ても、EGL経由で画面と地図が正常に表示される場合があります。

以下では、ソースコードから起動し、変更やビルドを行うための手順を説明します。

- N05 ZIP、Shapefile、GeoJSONを読み込み、属性・鉄道種別・BBoxで絞り込みます。
- Leaflet地図で線を描画し、頂点、地上／橋／トンネルを編集できます。Ctrl+Zで元に戻し、Ctrl+Yでやり直します。描画中は右クリックで最後の点を取り消せます。ダブルクリックまたは「線を確定」で名前を入力すると、描画した線が新規レイヤーに保存されます。
- 背景地図の追加、レイヤーの表示・順序・透明度、BBox履歴、過去の出力履歴の再出力、多言語表示に対応します。
- GeoJSON、Turnout向けOverpass JSON、NIMBY RailsのNRC1形式（モデル226）、PMTilesを出力します。「ファイル → 出力…」で、チェック済みの線データレイヤーをBBox・現在のフィルターで絞り込み、1ファイルにまとめます。背景地図と履歴レイヤーは通常出力に含めません。
- Leaflet本体を同梱しています。背景タイル、OSM取得、標高取得にはネットワークが必要です。

## ソースから起動する

GitHubの「Code → Download ZIP」からソースコードをダウンロードして展開するか、次のコマンドで取得します。以降のコマンドはプロジェクトのルートで実行してください。

```text
git clone https://github.com/Ikumyon/NRClipBuilder.git
cd NRClipBuilder
```

Python 3.14の通常版、Rust、Node.js 24、C/C++ビルド環境を用意し、グローバルのパッケージを継承する仮想環境（`python -m venv --system-site-packages .venv`）を作成し、有効にして実行します。WindowsのC/C++ビルドにはVisual Studio Build Tools、LinuxにはGCC等が必要です。

```text
python -m pip install -r packaging/requirements-build.txt
npm --prefix src/web ci
npm --prefix src/web run build
python -m maturin develop --release --locked
python -m nrclip_builder
```

Python依存は原則として同じマイナーバージョン内の更新を許可します（例：`PySide6~=6.12.0`は6.12系）。Rust・npm依存はcaret範囲を使い、1以上は同じメジャー内、0系は同じマイナー内の更新を許可します。`Cargo.lock`と`package-lock.json`は解決済みバージョンを記録し、更新は`cargo update`／`npm --prefix src/web update`で行います。

データファイルを引数として渡せます。`python -m nrclip_builder example.geojson`

## 変更とビルド

Pythonのコードを変更したら、アプリを再起動します。地図UIを変更したら`npm --prefix src/web run build`、Rustのコードを変更したら`python -m maturin develop --release --locked`を実行してから起動してください。

静的解析・整形確認と、配布用アプリのビルドは次のコマンドで実行できます。Windows向けはWindows、Linux向けはLinuxでビルドしてください。

```text
cargo clippy --locked --all-targets -- -D warnings
cargo fmt --all --check
npm --prefix src/web run format:check
python -m PyInstaller --noconfirm --clean packaging/nrclip_builder.spec
```

配布用アプリは`dist/NRClipBuilder/`に生成されます。実行ファイルだけでなく、このフォルダー全体が必要です。

Linuxの配布ビルド前には`python packaging/build_fcitx.py`を実行してください。`cmake`、`extra-cmake-modules`、X11／XCB／xkbcommon／OpenGL／EGL／Vulkan／Waylandの開発パッケージと`wayland-protocols`が必要です。同スクリプトはPySide6と同じバージョンのQt SDKを取得してFcitxプラグインをビルドし、PySide6のQtでロードできることを確認します。SDKは配布物には含めません。

ソースからのビルドでは、バージョンは`0.0.0-dev`です。`python -m nrclip_builder --version`で確認できます。

## コード構成

- `src/python/nrclip_builder/`：画面、アプリ状態、サービス、GIS読込・OSM通信。
- `src/native/src/`：型付きデータセット、検索・クリップ、路線接続・曲線計算、NRC1変換、OS固有処理。
- `src/web/src/`：React＋TypeScriptの地図UI、Leafletの描画・編集、型付きQt WebChannel通信。CSSは地図と操作ボタンの表示に使用します。
- `packaging/`：配布設定・ランチャー・ビルド用依存関係・バージョン設定と確認スクリプトです。
- Webの生成物は`src/python/nrclip_builder/resources/map/`へビルドし、wheelと配布物に同梱します。生成物を直接編集せず、`src/web/`のソースを変更して再ビルドしてください。Node.jsは開発・CI専用で、利用者には不要です。
- PyO3の必須拡張をmaturinでビルドします。長い処理はQtのワーカーで実行し、Rust計算中はPythonから離脱します。正規表現の評価時だけPython標準の`re`を呼び出します。
- データをRust側で保持し、未変更の地物を共有します。選択結果は変更前のスナップショットを保持でき、削除や編集が進んでも実行中の出力は影響されません。
- 地図はQt WebChannelで更新します。ページの再読込やタイトル文字列による通信は使用しません。属性表は必要なページの属性だけを取得します。
- 正規表現はPython標準`re`の構文で、先読み・後読み・後方参照に対応します。元の属性文字列を検索し、通常は大文字小文字を無視します。式内の明示指定も尊重します。鉄道種別と属性検索は組み合わせて表示・出力に同じ条件を適用します。
- SHPはPRJがあればEPSG:4326に変換し、PRJなしはWGS84として扱います。DBFはCPGを優先し、CPGなしではUTF-8／CP932／Shift-JIS／Latin-1の順に判定します。

## 出力

「ファイル → 出力…」を開くと、その時点の対象レイヤー・データ・BBox・フィルターが固定されます。NRC1／PMTiles／GeoJSON／Turnout JSONのタブで形式を選び、保存先を指定して出力してください。形式を切り替えても入力した設定は保持され、形式別設定と最後の形式はセッションに保存されます。NRC1の縮尺・曲線設定はNRC1だけに適用します。PMTilesのズームは初期値0〜14、指定可能範囲は0〜22です。

履歴タブの「再出力…」は、選択した履歴の保存済みデータとBBoxを使用します。現在のチェック状態やフィルターには左右されません。ファイルの保存成功後だけ新しい履歴を追加します。

NRC1で「既存ファイルをリネームして残す」を選ぶと、たとえば既存の `unchi.nrclip` は `unchi.bak.nrclip` に移り、新しい出力は `unchi.nrclip` に保存されます。退避名が使用済みの場合は `unchi.bak-2.nrclip` 以降を使います。

### NIMBY RailsでPMTilesを使う

PMTilesは背景の鉄道地図を表示するための形式です。ゲーム内で建設・運行する線路を出力する場合はNRC1を選んでください。

NIMBY Rails 1.19以降の「Map options → Sources → New source」から、出力したローカルの`.pmtiles`を地図ソースとして追加します。OpenMapTilesの鉄道表示に対応するスタイルを使用してください。レイヤー名は`transportation`、`class=rail`、鉄道種別は`subclass`です。橋は`brunnel=bridge`、トンネルは`brunnel=tunnel`、地上は`brunnel`属性なしで区別します。色と線種はゲーム側のスタイルに従います。専用スタイルModは生成しません。

PMTiles v3にgzip圧縮したMVTを格納し、外部ツールなしで生成します。最大ズームでは座標の量子化のみ、低ズームでは簡略化を行います。元データに構造情報がない線は地上として扱い、地上・橋・トンネルの推測はしません。属性は[OpenMapTilesのtransportationスキーマ](https://github.com/openmaptiles/openmaptiles/blob/master/layers/transportation/transportation.yaml)に合わせています（スキーマ：CC-BY）。元データの利用条件・出典表示も別途確認してください。

## 保存と復旧

設定・レイヤーデータ・履歴・描画途中の線は、アプリのルート直下にある`.userdata/session-v1.json`にまとめて自動保存します。開発時はプロジェクトのルート、配布版は実行ファイルのあるフォルダーが基準で、起動時の作業フォルダーには依存しません。ブラウザー用プレビューも`.userdata/`に保存します。保存先の解決・Windowsの隠し属性・ファイルの置換はRustが担当します。保存に失敗すると通知し、以前の保存データを維持します。出力履歴への追加はファイルの出力成功後に行います。

「ファイル → バージョン履歴」から、削除・破棄・セッション切り替え直前や、定期保存時のセッション全体を復元できます。各版は `.userdata/session-versions/` に保存され、操作直前の版と定期版をそれぞれ最新20件まで保持します。

旧Python実装、旧設定・復旧形式、旧起動スクリプトには対応しません。旧ユーザーデータは自動移行も削除もしません。読めない新形式セッションも自動上書きせず、エラーを表示します。

## ライセンス

MIT。`LICENSE`と`THIRD_PARTY_NOTICES.md`を参照してください。NRC1と路線計算の一部はAlex Sørlie氏の[Turnout](https://github.com/SuperManifolds/Turnout)を基にしています。Leafletのライセンスは同梱しています。
