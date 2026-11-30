# 任务预览接口

Goal 的 `review_plan` 和 Task 的 `review.plan` 记录所选 Preview。Preview 正文与资产随卡片同步。

- `{ "previews": ["copy"] }` 选择 Preview ID。响应同时包含兼容字段 `rule: ""`。
- `{ "previews": [] }` 或 `[]` 表示明确无 Preview。创建时省略表示待定，编辑 Goal 时省略则保留已有选择。
- Goal 通过 `PUT /v1/discussions/{id}/draft` 或 `wildcrane_draft_save` 保存选择。修改任务选择使用 `POST /v1/tasks/{id}/review`。

```json
{"operation":"plan","review_revision":8,"review_plan":{"previews":["copy"]}}
```

`preview_definitions` 可和选择一起更新，也可单独提交。服务会用 Studio 和任务的有效目录验证 ID。旧 `review_flow`、带节点的数组和非空 `rule` 返回 `400 bad_request`。

## 确认和执行

后续 Preview 依赖前置 Preview 时，使用 `PATCH /v1/tasks/{id}/questions` 写入 `mode: "confirm"` 的开放问题。用户点「确认」后，任务对话携带答案继续准备后续 Preview。修改意见也通过任务对话提交。

任务准备齐备后，`can_execute: true` 显示「执行」。调用 `POST /v1/tasks/{id}/execute`，提交 `{ review_revision, runtime? }`。审核版本已变化时返回 `409 review_outdated`。仍有开放问题或回复正在生成时拒绝执行。Agent 通过已提交的任务卡表明准备完成。可用 `POST /v1/tasks/{id}/resume` 接续搁置的旧任务。

明确指定直接实施的启动请求继续支持 `skip_plan: true`。Goal 的启动和运行时规则见 [Goal Preview 接口](goal-previews.md)。

## 历史数据

`GET /v1/tasks/{id}/decisions` 保留已提交的决定。Task 审阅响应及共享审阅保留历史阶段、冻结快照、已批准成果和资产版本。旧待审阶段归档在 `review.stages`，状态为 `superseded`，原状态和版本仍可读取。

旧 `POST /v1/tasks/{id}/decisions` 和 `POST /v1/tasks/{id}/review` 的 `request_approval`、`status`、`revise` 操作返回 `410 preview_approval_retired`。

## CLI

```sh
akb task review W-818
akb task review W-818 --previews copy
akb task review W-818 --add-previews examples
akb task review W-818 --preview-definitions-file revised-previews.json
akb task update-questions W-818 --append 'Confirm the draft and continue to examples?' --mode confirm
```

`akb task show` 可读取历史批准版本。并发更新时重新读取任务并重试。

## Deployment and rollback

See [Preview approval cutover](../deploy.md#preview-approval-cutover-w-1357) for the public compatibility window, affected callers and migration order.
