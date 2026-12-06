# 目标错误（英文 message/reason；调用方按现有错误码处理）

PUT /v1/discussions/{id}/draft：输入 expectedVersion 与 goals；成功返回讨论，冲突返回 409/version_conflict 和最新 discussion。
POST /v1/discussions/{id}/goals/{goal}/start 接收 `expectedVersion`、`action?`（`start` 或 `refine`）、`project?`、`machine?` 和 `runtime?`。`runtime` 指定首个操作的运行环境。已确定且没有审阅点的目标直接实施，显式 `refine` 先细化。成功返回任务，外部讨论重复调用返回原任务。
`akb goal` 编辑目标及所选 Preview，校验失败时以非零状态退出。创建须提供 `--body <markdown>` 或 `--body-file <path>`。更新时省略两者会保留正文。

`akb raw previews --triggers [--studio <id>] [--workspace <id>]` 查询已启用要点；[完整接口](goal-previews.md)。

| 场景 | 英文文字 |
| --- | --- |
| HTTP 草稿缺失或非数组，400/bad_request | goals must be an array. |
| HTTP 保存冲突，409/version_conflict | The goals have changed. Read them again before saving. |
| HTTP 目标不存在，404/not_found | No goal has this id. |
| HTTP 已开始，409/conflict | This goal has already been started. |
| HTTP 启动动作无效，400/bad_request | action must be start or refine. |
| HTTP 显式 start 但审核安排待定，409/conflict | Set the goal review plan before starting. |
| 数据库工作室变化，409/conflict | This goal's studio has changed. |
| CLI 本地草稿缺少目标数组 | The goals array is missing or invalid. |
| CLI 创建缺少正文来源 | Provide the goal body with --body or --body-file. |
| CLI 同时指定两个正文来源 | Use only one of --body and --body-file. |
| CLI 正文为空 | The goal must not be empty. |

调用例：PUT /v1/discussions/dsc_1/draft，JSON 为 {"expectedVersion":2,"goals":[]}；POST /v1/discussions/dsc_1/goals/idea_1/start，JSON 为 {"expectedVersion":2}。
CLI 例：akb goal save --id idea_1 --title "Ship the report"。

- **发布**：[审核计划部署与回滚](task-review.md#deployment-and-rollback)要求 CLI、Runner、Cloud 与 Web 使用同一契约。
- **网页**：保留现有中英文错误展示及恢复操作，按错误码处理响应。
