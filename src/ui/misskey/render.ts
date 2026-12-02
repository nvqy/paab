import type { MisskeyInboundView } from "../../misskey";
import { MISSKEY_WEBHOOK_PATH } from "../../misskey";
import { csrfInput } from "../csrf";
import { html, type SafeHtml } from "../html";
import { formatTimestamp } from "../layout";

export interface MisskeyStreamStatus {
	configured: boolean;
	connected: boolean;
	lastEventAt: string | null;
	lastError: string | null;
}

export interface MisskeyPageData {
	csrfToken: string;
	current: MisskeyInboundView | null;
	stream: MisskeyStreamStatus | null;
}

export function renderMisskeyPage(data: MisskeyPageData): SafeHtml {
	const c = data.current;
	return html`
		<div class="stack">
			<div>
				<h1>Misskey</h1>
				<p class="muted">
					Misskey のボットへのメンション（<code>@ボット エージェント名 本文</code>）を、
					paab の質問として指定したエージェントに送ります。エージェント名を省略するとデフォルト宛先に送ります。
					Misskey の Webhook の送信先は <code>https://&lt;Worker URL&gt;${MISSKEY_WEBHOOK_PATH}</code>、
					イベントは「メンション」「返信」にします。
				</p>
				<p class="muted">
					シークレットが一致し、ボットフラグのないアカウントからの投稿だけを受け付けます（ボット自身は除外）。
					質問は許可ルール（送信元エージェント → 宛先 → カテゴリ）にも従うため、使うエージェントへのルールを
					<a href="/admin/rules">ルール・カテゴリ</a>で追加してください。
				</p>
				${
					c === null
						? html`<p class="muted">現在は未設定です（受信は 404 を返します）。</p>`
						: html`<p class="muted">最終更新: ${formatTimestamp(c.updatedAt)}</p>`
				}
			</div>
			<form class="card stack" method="POST" action="/admin/misskey/save">
				${csrfInput(data.csrfToken)}
				<div class="field">
					<label for="mk-url">インスタンスの URL（パスなし）</label>
					<input id="mk-url" type="text" name="instance_url" value="${c?.instanceOrigin ?? ""}" placeholder="https://misskey.example" required>
				</div>
				<div class="field">
					<label for="mk-bot">ボットのユーザー名（@ なし）</label>
					<input id="mk-bot" type="text" name="bot_username" value="${c?.botUsername ?? ""}" maxlength="20" required>
				</div>
				<div class="field">
					<label for="mk-secret">Webhook シークレット（Misskey の Webhook 設定と同じ値。空欄なら保存済みの値を維持）</label>
					<input id="mk-secret" type="password" name="hook_secret" value="" autocomplete="off">
				</div>
				<div class="field">
					<label for="mk-sender">送信元エージェント（質問の送り手として記録される）</label>
					<input id="mk-sender" type="text" name="sender_agent" value="${c?.senderAgentName ?? ""}" required>
				</div>
				<div class="field">
					<label for="mk-cat">カテゴリ</label>
					<input id="mk-cat" type="text" name="category" value="${c?.categoryName ?? ""}" required>
				</div>
				<div class="field">
					<label for="mk-default">デフォルト宛先のエージェント（空欄ならエージェント名のないメンションは無視）</label>
					<input id="mk-default" type="text" name="default_agent" value="${c?.defaultAgentName ?? ""}">
				</div>
				<div class="field">
					<label for="mk-token">ボットのアクセストークン（ストリーミング用。入力すると接続を開始。保存後は再表示されない。空欄なら変更なし）</label>
					<input id="mk-token" type="password" name="stream_token" value="" autocomplete="off">
				</div>
				<p class="muted">
					ストリーミング: ${
						data.stream === null
							? "未設定"
							: !data.stream.configured
								? "トークン未登録"
								: data.stream.connected
									? "接続中"
									: html`未接続${data.stream.lastError === null ? "" : html`（${data.stream.lastError}）`}`
					}
				</p>
				<div class="actions">
					<button class="btn btn-primary" type="submit">保存</button>
				</div>
			</form>
			${
				c === null
					? false
					: html`
						<form method="POST" action="/admin/misskey/delete">
							${csrfInput(data.csrfToken)}
							<button class="btn" type="submit">設定を削除</button>
						</form>
					`
			}
		</div>
	`;
}
