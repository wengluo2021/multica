# 01｜pgvector 与 Milvus 对照实验报告

> 项目：Incident Copilot。实验日期：2026-12-29。本文依据三次完整运行的原始产物复核，补算 P99；未重新运行数据库实验。Qdrant **未实测，仅原理与工程对照**，不计入任何结果。

**决策：当前项目继续用 PostgreSQL + pgvector。** 两边使用同一批向量，**900 对查询前五名顺序完全一致**。静态语料的 `Bounded` 轮，Milvus 平均只快 **3.00 ms**；为了这几毫秒新增独立服务和数据同步链路，当前不划算。这个毫秒级差异只属于 `Bounded` 轮：两次 `Strong` 轮中，Milvus 平均分别慢 **348.22 ms** 和 **366.10 ms**。三轮不能合并成一个延迟结论。

## 1. 实验背景：为什么排障手册要用向量检索

用户不会每次都照抄手册标题。例如有人说“旧实例退出前请求断了，工单编号没拿到”，手册可能写作“滚动发布连接排空”和“业务写入结果不明”。关键词适合找 `SIGTERM`、`NOAUTH` 或具体错误码；向量则提供另一条路，把提问和手册片段编码成数字，找说法不同但含义相近的资料。RAG 用候选原文及出处给生成模型当参考，模型给排障建议，不直接执行变更。

项目现有 **50 篇**自编手册，切成 **450 个**片段，各有一个 **512 维**向量。其中 **350 个**正文片段进入本次检索；其余片段按正文筛选规则排除。检索范围按工作区和语料集约束。题集覆盖旧场景、新故障、多手册问题，以及描述不全或语料没有答案的请求。多个片段看起来相似，并不代表能解释同一故障；无证据题也可能有相似邻居。

大白话：**向量是卡片上的坐标，数据库帮你找卡片，卡片原文才是证据。** pgvector 给已有业务库加查找能力；Milvus 则另设一个服务承接查找。选型要同时看命中的资料、耗时、更新后怎么保持原文和向量对应。

## 2. 对比目标与非目标

| 要验证 | 不从本实验推断 |
| --- | --- |
| 同一批片段向量、同一个查询向量和余弦度量下，两个后端返回的片段 ID 和前五顺序是否一致 | 换嵌入模型、分块方案或融合算法能否提高效果 |
| 当前机器上，两条完整的客户端查询路径在串行静态读下的耗时；分别保留 `Strong` 与 `Bounded` 设置结果 | 数据库距离算子微基准、端到端问答速度、生产并发吞吐和跨机器通用性能 |
| 把独立服务带来的导入、数据同步和运维要求摆在一起，判断当前项目是否值得迁移 | 证明某个引擎全面更快、评估已生效的 HNSW/IVF、验证边写边查和多租户隔离 |

本实验两边都用向量；前面的关键词、向量、混合对照是在比检索方法，不能混用两组指标。Qdrant 未部署参与此次测试，不能用 Milvus 的数字替它下结论。

## 3. 实验环境与版本

| 项目 | pgvector 路径 | Milvus 路径 |
| --- | --- | --- |
| 版本 | PostgreSQL **17.12**（`Debian 17.12-1.pgdg13+1`），pgvector **1.0.0**；见运行 `manifest.json` | Milvus Standalone **2.5.27**；镜像摘要 `sha256:ea3b924dfb2129fa2daca569eab657b4fcebc4baaed5706cf30d51e19d99b0c9` |
| 部署 | 宿主上已有 PostgreSQL 容器，连接专用 `incident_copilot` 数据库；使用项目现有客户端和 SQL | 同宿主临时 Docker 容器，本地存储和嵌入式 etcd，仅绑定回环地址，REST 接口 |
| 资源约束 | 【待补：实验时 PostgreSQL 容器的 CPU 和内存限制及后台负载快照】 | 2 CPU 配额、1200 MiB 内存上限；配额不是实际 CPU 用量 |
| 向量与数据规模 | 512 维；全快照 50 篇、450 片段，实际候选 350 条 | 同 350 条，`FloatVector(512)`，保留片段 ID |
| 距离和实际路径 | 余弦距离 `<=>`，现有查询先物化合规候选，再做精确距离排序；无 ANN 参数 | 配置 `FLAT` / `COSINE`；`indexedRows = 0`，按小分段扫描解释；未用 HNSW、IVF 或量化 |
| 读取设置 | 单连接、`REPEATABLE READ READ ONLY` 快照 | 索引和集合核验后分别运行 `Strong`、`Bounded` 搜索 |

宿主 CPU 型号、物理及逻辑核数、内存规格、磁盘型号与文件系统：【待补：实验当时的硬件和操作系统快照】。每轮客户端 Node.js、Python、ONNX Runtime 的确切版本：【待补：与三次完整运行对应的版本记录】。题集冻结包含模型和分词器的制品校验；其他检索实验的运行时记录不直接当成本实验的版本。未清空操作系统或数据库缓存，未测冷启动基线；两个查询路径的协议、结果构造和资源配额不完全相同。

## 4. 数据与查询集构造

### 4.1 文档向量怎么生成并对齐

项目先按 Markdown 标题和排查步骤切片，再用 `Xenova/bge-small-zh-v1.5` 的 ONNX INT8 模型编码，使用 CLS 池化和 L2 归一化。落库记录片段正文、来源、内容哈希、模型指纹及向量输入指纹；原文改变时不能沿用旧向量。本实验**不在两端各跑一遍文档向量化**：从验证过的 PostgreSQL 快照直接导出 350 个正文片段的 ID 和向量，验证维度、有限数值及范数，再按原 ID 导入 Milvus。

三次完整运行的导出向量哈希一致：`5fe65b2f152c3d5f63b06d76d9a5c7bb1273a1ea6fb3811c02938c82a56b70a4`。每轮查询前后均核对全量 PostgreSQL 快照，同一哈希覆盖文档、片段和实际保存的向量；Milvus 侧核对插入计数、集合强一致计数及返回 ID 的范围。未保存 Milvus 全向量回读的逐条比特对账：【待补：如需验证服务侧保存精度，增加回读比对】。

### 4.2 900 对是什么

冻结题集 [retrieval-cases.v2.json](../examples/plugins/incident-copilot/evals/retrieval-cases.v2.json) 有 **100 道不同问题**：88 道有证据标注、6 道描述不全、6 道在语料中无依据。每次完整运行每题用同一个查询预处理和嵌入模型编码一次，保留向量在内存中，交给两端复用。三次完整运行的 `queries.json` 中，相同题号的查询向量哈希逐题一致。

一对查询 = 同一题在 pgvector 查一次 + 在 Milvus 查一次。**100 题 × 每次 3 轮 × 3 次完整运行 = 900 对（1,800 次查询）**。这是对同一题集的重复测量，不是 900 道独立题，也不提供独立泛化样本。

### 4.3 度量与过滤是否相同

- **度量一致**：PostgreSQL `embedding <=> query` 是余弦距离，越小越近；客户端用 `1 - distance` 表示相似度。Milvus 用 `COSINE`，按相似度返回。不能只看 REST 字段名 `distance` 就按升序重排。两边没有把欧氏距离（L2）或内积当作测试度量；向量的 L2 归一化是预处理，不等于查询采用 L2 距离。
- **候选范围相同，过滤做法不同**：pgvector SQL 在查询时限定工作区、语料集、正文、模型指纹和输入有效性，再排距离。Milvus collection 预先只导入该范围的 350 条记录，字段只有 ID 和向量；没有在每次搜索中执行等价的动态 metadata 条件。这轮可对比相同候选集合的排序，不能回答复杂组合过滤或多租户混放的性能。

## 5. 测试方案

```mermaid
flowchart TD
    A[冻结手册快照和 100 道题] --> B[核验 PostgreSQL 原文和向量指纹]
    B --> C[物化同范围正文候选]
    B --> D[导出 350 个 ID 和原向量]
    D --> E[Milvus 批量导入并核验计数及索引状态]
    A --> F[每题生成一个查询向量]
    F --> G[pgvector 余弦 Top-5]
    F --> H[Milvus 余弦 Top-5]
    C --> G
    E --> H
    G --> I[成对比较 ID 顺序和客户端耗时]
    H --> I
    I --> J[逐题留存并复核快照]
```

### 5.1 准备、索引与查询

1. PostgreSQL 使用现有存量库，不重建向量、不切换 HNSW。Milvus 每次新建随机命名的集合，最多每批插入 100 条，调用 `flush`，请求建立 `FLAT` / `COSINE` 索引，再加载集合。
2. 同时检查服务声明的索引类型、状态、实际索引行数和强一致计数。本实验返回 `Finished`、实际索引行数为 0，集合计数为 350。**配置名和状态不够证明已建索引**：完整运行按分段扫描记录。尝试改小索引阈值的失败轮单独留存，不算作查询对。
3. 每次跑三轮、逐题串行，按题号和轮号奇偶交替先查哪一端。每个请求取 5 条；查询同批快照，无生成、无并发写入。两端都使用预计算的查询向量；第一个查询未从统计中删除，也没有统一清空缓存。
4. 每个样本从应用发起调用前计时，到结果解码和映射后停止，涵盖本地通信。现行 PostgreSQL 路径直接返回片段字段，Milvus 路径拿返回 ID 在内存映射出处。建连、模型启动、查询向量化、导入、评分和产物写盘另计；没有测 Milvus 命中后再远程回 PostgreSQL 取原文的成本。

### 5.2 指标与口径

| 指标 | 怎么算 | 本轮采用情况 |
| --- | --- | --- |
| Top-5 顺序一致率 | 两边 5 个片段 ID 逐位相同才算 1 对；除以完成的成对查询数 | 已测；也记录忽略顺序后的集合一致、首条一致和共同片段的分数差 |
| 业务 Recall@K | 对每道有标注题，`前 K 找到的标注片段数 / 该题标注片段数`，再按题取宏平均 | K = 5；每次完整运行取第一轮的 88 道有证据题汇总，特殊题不算分母；其他 K：【待补：需要时按目标 K 重新检索】 |
| 首条相关 / Hit@5 | 首条属于人工标注 / 前五至少有一条人工标注 | 已测；不是答案正确率，也不是近似索引对精确索引的召回 |
| 均值、P50、P95、P99 | 每种设置每端 300 条延迟，均值取算术平均；百分位将样本升序排列取第 `ceil(n × p)` 个 | P50/P95 来自汇总；P99 从逐题 `.ms` 补算；比较前不跨设置合并 |
| 内存与磁盘 | 理想口径为同生命周期的空载、装载、稳定查询及峰值采样，另记录完整目录、数据和索引空间 | 只有部分清理后单点采样和 Milvus 数据目录读数，缺项见 §6.3 |
| 写入和同步成本 | 分开测插入、落盘、索引和就绪；双库还要测源数据提交到可搜索的时差、重试、删除和重建 | 仅采到 Milvus 初始化分段计时；没有实时双库同步或等价写入压测 |

## 6. 实测结果

### 6.1 排名与业务标签

**900 对查询前五名顺序完全一致。** 每次完整运行都是 300/300，首条和忽略顺序后的集合也均一致。各次运行共同候选的最大相似度分差都是 `1.0036284914249904e-7`，未改变本样本的 Top-5 排序。

| 指标 | pgvector | Milvus | 解释 |
| --- | ---: | ---: | --- |
| Recall@5 | 82.20% | 82.20% | 88 道有标注题的宏平均 |
| 首条相关 | 60/88 | 60/88 | 第一条在标注中 |
| Hit@5 | 84/88 | 84/88 | 前五至少命中一个标注片段 |

### 6.2 延迟，单位：ms，每行 300 次

| 对照设置 | 后端 | 均值 | P50 | P95 | P99 |
| --- | --- | ---: | ---: | ---: | ---: |
| `Strong` 初轮 | pgvector | 7.12 | 6.80 | 8.78 | 11.53 |
| `Strong` 初轮 | Milvus | 355.34 | 386.50 | 400.29 | 401.32 |
| `Strong` 复测 | pgvector | 7.15 | 6.79 | 9.06 | 12.71 |
| `Strong` 复测 | Milvus | 373.25 | 386.98 | 400.06 | 400.64 |
| `Bounded` 静态语料 | pgvector | 7.27 | 6.84 | 9.67 | 11.93 |
| `Bounded` 静态语料 | Milvus | 4.26 | 3.89 | 6.62 | 9.33 |

按原始值相减再四舍五入，`Bounded` 轮 Milvus 的均值低 **3.00 ms**、P95 低 **3.05 ms**，这就是几毫秒差异的具体口径。两次 `Strong` 轮的差距是数百毫秒，不能忽略。`Strong` 与 `Bounded` 对可见数据的新鲜度要求不同；静态导入后查到同一结果，并不验证并发写入下也能看到同一版本。客户端只测到了总耗时，没有 Milvus 内部跟踪，不能断言两轮额外耗时都由某个等待机制造成。两个 `Strong` 轮之间还重启了临时实例并尝试调整阈值，不当作严格的单变量重复实验。

### 6.3 初始化、资源及缺测项

| 项目 | 实测 | 不能据此得出的结论 |
| --- | --- | --- |
| Milvus 初始化，`Strong` 初轮 | 建集合 43.52 ms；提交 350 条 171.24 ms；`flush` 调用返回 606.69 ms；请求建索引 4.81 ms；加载和核验 831.65 ms | 4.81 ms 不是实际构建完索引的时间；【待补：pgvector 同批插入、持久化及就绪的可比基准】 |
| Docker 内存单点采样 | 清理实验集合后两次观察，Milvus / 已有 PostgreSQL 分别为 360.6 / 37.14 MiB、118.9 / 34.75 MiB | 不能作为查询峰值或同口径资源比；【待补：空载、装载、稳态、峰值与是否计入页缓存的统一采样】 |
| 存储占用 | Milvus 数据目录读数 274–276 MiB，包含服务和嵌入式 etcd 的开销；镜像约 896 MB，另计 | 不是 350 条向量的净大小；【待补：两端同阶段的正文、向量、索引及日志各自磁盘大小】 |
| 写后可见和同步 | 未执行在线更新、删除、双写或持续变更压测 | 【待补：写入吞吐、源提交到可搜索的 P50/P95/P99、积压恢复、删除和回滚耗时】 |

## 7. 为什么 Top-5 会完全一致

1. **数字相同**：Milvus 直接接收从 PostgreSQL 导出的文档向量。每题的查询向量也是两边共享，不存在换模型、版本、分词或把某一边单独重新编码的变量。
2. **尺子相同**：余弦相似度看向量方向；`1 - 余弦距离` 和直接按余弦相似度降序在数学上指同一排序。浮点实现可以造成细小差异，实测最大差约 `1.0e-7`，本次未改变名次；极近的分数或并列项不能假设两个引擎都按同一个 ID 打破平手。pgvector 查询显式按文档 ID、片段 ID 做次序约束，Milvus 本轮未手工重排。
3. **没有近似索引剪枝**：pgvector 在候选全集上精确排序；Milvus 虽声明 `FLAT`，小分段实际没有建成索引，仍在相同范围内扫描。候选规模只有 350 条，原样扫描即可得到同一批近邻。规模小是选择扫描的工程理由，相同度量与范围才是排序一致的主要原因。
4. **HNSW 参数不是本实验的变量**：`M` 控制图的邻接连接规模，`efConstruction`（pgvector `ef_construction`）影响建图时探索的候选，查询 `ef`（pgvector `hnsw.ef_search`）影响搜索时探索的候选。启用近似搜索后，某条真正相近的向量可能没被走到，过滤也可能进一步改变召回；本轮没有启用，三个参数均不适用。后续要按各引擎有效参数实测，不把同名或同数值参数自动视为同口径。精确实现可作为近似路径的参考答案。

## 8. 工程成本对比与排障

| 维度 | 现有 PostgreSQL + pgvector | 引入独立 Milvus 后 |
| --- | --- | --- |
| 运行组件 | 复用已运行的 PostgreSQL；插件使用专用数据库，不把表混进平台业务库 | 多一个向量服务端点、部署和升级流程；其他依赖取决于部署形态。原文、草稿和工单账本仍需 PostgreSQL |
| 数据同步与一致性 | 原文与向量同条记录，更新原文时可以在同一事务使旧向量失效 | 要同步新增、更新和删除；幂等 upsert、防旧事件覆盖新版本、重试和对账都要设计。`Strong` 管的是 Milvus 内部可见性，不能让尚未送达的数据凭空出现 |
| 备份与恢复 | 在同一套库的备份恢复路径中核对证据版本及向量有效性 | 要么协调两套恢复位点，要么定义以 PostgreSQL 为准、Milvus 可重建；恢复后检查最新版本、删除记录和权限范围 |
| 监控及故障域 | 监测查询尾延迟、连接数、工作集及检索是否影响业务；共用资源需要关注争用 | 搜索可独立扩缩容，也多出服务不可达、导入积压、索引未就绪等故障。需要监测两套查询和同步链路，并定义失败时的表现 |
| 权限与隔离 | 后端先鉴权并构造 SQL 条件，数据库字段不会自动授权 | 在向量服务实现可审计的集合/过滤约束，回源再次核对权限；过滤不是登录鉴权，线上也不能把实验的匿名回环部署直接搬过去 |
| 调试 | 单库核对片段 ID、版本、向量输入指纹和 SQL 计划 | 额外检查同步事件、Milvus 中的版本、查询一致性、分段/索引状态，以及命中后回到原文的映射 |

**常见问题的排查顺序：**

- **前五对不上**：先按题号核对查询向量哈希、两端有效 ID 集合、相似度方向和得分，再看浮点并列与近似参数。别在原因不明时先把阈值调松。
- **索引显示 `Finished`，延迟仍高**：查实际 `indexedRows`、候选数量、搜索策略及访问一致性，必要时抓服务端分段耗时。本次 `indexedRows = 0` 的产物正用于排除“已经比较了索引”的误读。
- **搜到过期手册**：对照源库和向量库的 ID、版本、内容哈希及删除标记，区分同步未完成、索引未就绪、请求允许旧读。上线前要测试删除后如何停止引用旧证据，而不只是测试还能搜到。

## 9. 结论与适用边界

**继续用 pgvector。** 这批手册的 Top-5 没有质量收益，`Bounded` 的静态读取只节省几毫秒；实测 `Strong` 也没有显示 Milvus 更快。为几毫秒差异加一个独立服务、一份向量副本和一条同步链路，不符合现阶段的投入产出。优先把有限时间用在确认原文、改进选材和核对引用，这是已经发现有实际影响的地方。

结论只覆盖同机、350 个正文候选、512 维、余弦 Top-5、单请求串行、读静态快照的实验条件。**不代表 pgvector 一定更快、Milvus 不适合大规模索引、两种一致性等价，或 RAG 回答准确率是 82.20%。**

## 10. 什么时候重新评估 Milvus

不用凭向量条数拍板。先约定检索延迟、吞吐、读写可见性和业务召回目标，再在真实负载里找到卡点。项目尚未给出具体切换门槛：【待补：团队确认的查询 P95/P99、目标 QPS、召回下限、写后可见及恢复目标】。

| 触发条件 | 下一轮怎么验证 |
| --- | --- |
| 每个工作区的有效数据量、维度或总写入量明显增加 | 用真实或有代表性的扩展语料，逐级增加规模；测试精确基线、实际索引生效后的近似召回、建索引耗时和空间 |
| 并发和尾延迟越过约定目标 | 固定并发和请求比例，比两端 P95/P99、吞吐、超时率及 CPU；记录缓存状态和资源配额 |
| 搜索与工单写入争用数据库资源，检索需要独立扩缩容 | 混部回放业务读写和检索，量化隔离后的改善，同时验证额外网络往返和回源成本 |
| 多租户数据冷热或大小差距明显，过滤表达式更复杂 | 用真实权限范围、高低选择性过滤和热点租户测召回、尾延迟及跨租户隔离；不要用一个预切 collection 代替这项验证 |
| 文档频繁新增、改写、删除，或需更换模型 | 测同步延迟、积压恢复、删除可见性、全量重建与切换回滚；演练服务失败和备份恢复，记录人工成本 |

## 11. 附录：配置、SQL 和复现清单

### 11.1 PostgreSQL / pgvector 示例

下面的表名仅供独立沙盒练习。真实项目的查询见 [`search-vector.ts`](../examples/plugins/incident-copilot/server/src/search-vector.ts)，含模型指纹、向量输入有效性和正文筛选；本实验未执行以下建表或可选 HNSW 命令。

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE lab_runbook_chunk (
    workspace_id uuid NOT NULL,
    corpus text NOT NULL,
    chunk_id text NOT NULL,
    content text NOT NULL,
    embedding vector(512),
    PRIMARY KEY (workspace_id, corpus, chunk_id)
);

-- 精确查询示意。通过驱动绑定工作区、语料和同一个 512 维查询向量。
PREPARE lab_exact(uuid, text, vector) AS
WITH candidates AS MATERIALIZED (
    SELECT chunk_id, content, embedding
    FROM lab_runbook_chunk
    WHERE workspace_id = $1 AND corpus = $2 AND embedding IS NOT NULL
)
SELECT chunk_id, content, 1 - (embedding <=> $3) AS cosine_similarity
FROM candidates
ORDER BY embedding <=> $3, chunk_id COLLATE "C"
LIMIT 5;

-- 可选：另做近似索引实验，使用语料副本，不改变精确基线。
CREATE INDEX CONCURRENTLY lab_runbook_chunk_cos_hnsw
    ON lab_runbook_chunk USING hnsw (embedding vector_cosine_ops);

-- 在副本上另测 ANN 路径；仅建索引不代表上面的物化精确查询会用它。
-- 参数由实验计划指定，记录 SHOW hnsw.ef_search 及 EXPLAIN 的实际执行计划。
PREPARE lab_ann(uuid, text, vector) AS
SELECT chunk_id, content FROM lab_runbook_chunk
WHERE workspace_id = $1 AND corpus = $2 AND embedding IS NOT NULL
ORDER BY embedding <=> $3
LIMIT 5;
```

`CREATE INDEX CONCURRENTLY` 在事务块外单独执行。近似查询的过滤与返回数需要检查，用精确查询按同范围做对照。拟测 HNSW 的 `m`、`ef_construction`、`hnsw.ef_search`：【待补：独立近似实验的参数矩阵】。

### 11.2 Milvus collection、index、search 示例

以下 TypeScript 片段展示 [实际脚本](../examples/plugins/incident-copilot/server/src/benchmark-milvus-cli.ts) 的请求形状，`queryVector` 由嵌入流程给出。三组请求分别提交到 `/v2/vectordb/collections/create`、`/v2/vectordb/indexes/create`、`/v2/vectordb/entities/search`；中间插入数据、`flush`、加载和核验见脚本。

```ts
const collectionName = "runbooks_lab";

const createCollection = {
  collectionName,
  schema: {
    autoId: false,
    enableDynamicField: false,
    fields: [
      { fieldName: "id", dataType: "VarChar", isPrimary: true,
        elementTypeParams: { max_length: "128" } },
      { fieldName: "vector", dataType: "FloatVector",
        elementTypeParams: { dim: "512" } },
    ],
  },
};
const createIndex = {
  collectionName,
  indexParams: [{ fieldName: "vector", indexName: "vector_flat",
    metricType: "COSINE", params: { index_type: "FLAT" } }],
};
function searchRequest(queryVector: number[], consistencyLevel: "Strong" | "Bounded") {
  return { collectionName, data: [queryVector], annsField: "vector", limit: 5,
    searchParams: { metricType: "COSINE", params: {} }, consistencyLevel };
}
```

该集合预先限定了范围，没有动态过滤。如果要测试动态过滤，另建包含工作区和文档状态等字段的集合，在两端应用同样的筛选条件并核对合规 ID。若要上线 HNSW，先核验索引实际覆盖的行数和使用情况，再比较参数与召回。

### 11.3 复现步骤与核对清单

- [ ] 在仓库根目录准备专用 `incident_copilot` 数据库、已导入且向量化的 50 篇冻结手册，以及插件 `.env` 中的演示工作区、模型和 Python 运行配置。数据库连接用 `INCIDENT_COPILOT_DATABASE_URL` 注入，不写进产物。
- [ ] 启动隔离的临时 Milvus 实例。镜像、健康检查和端口命令见 [工程记录](../examples/plugins/incident-copilot/evals/milvus-exact-benchmark.md)。核对版本、限制和空载资源；如果要严格复刻各轮实例设置，补录容器完整配置差异。【待补：强一致复测实例完整配置快照】
- [ ] 依次执行 `Strong` 和 `Bounded`，把结果保存在各自的新目录。不要用 `Bounded` 的延迟代替 `Strong` 的测量，也不要把新跑的数字覆盖旧产物。

```sh
MILVUS_PORT=$(docker port incident-copilot-milvus-bench 19530/tcp)
export INCIDENT_COPILOT_MILVUS_URL="http://$MILVUS_PORT"
INCIDENT_COPILOT_MILVUS_CONSISTENCY=Strong pnpm --filter @multica/incident-copilot retrieval:benchmark-milvus
INCIDENT_COPILOT_MILVUS_CONSISTENCY=Bounded pnpm --filter @multica/incident-copilot retrieval:benchmark-milvus
```

- [ ] 核对 `setup.json` 的集合计数为 **350 条**正文向量，检查 `indexedRows`，按实际路径命名本轮。用 `manifest.json` 的题集、模型制品、向量及期初快照哈希，与其他运行及 `summary.json` 的期末快照对照。用 `queries.json` 按 100 道冻结题核对查询向量。
- [ ] 每次完整运行应有 300 份 `round-*-r*.json`；逐位核对 `comparison.sameRank` 和 `pgvector.hits` / `milvus.hits`，用其中 `.ms` 重算所有分位数。
- [ ] 清理临时实例；脚本清理自己的 collection，保留本地结果和失败记录。

| 原始产物目录（插件本地 `evals/results/`，不提交 Git） | 内容 |
| --- | --- |
| `milvus-exact-2026-12-29T11-08-35-419Z/` | `Strong` 初轮，300 对 |
| `milvus-exact-2026-12-29T11-24-25-929Z/` | `Strong` 复测，300 对 |
| `milvus-exact-2026-12-29T11-22-53-686Z/` | `Bounded`，300 对 |
| `milvus-exact-2026-12-29T11-06-02-193Z/`、`milvus-exact-2026-12-29T11-18-41-846Z/`、`milvus-exact-2026-12-29T11-21-11-179Z/` | 在集合或索引核验阶段中止，未计入 900 对 |

延伸阅读：[RAG 实验与实现报告](../RAG实验与实现报告.md)、[Milvus 介绍](02-Milvus介绍.md)、[Qdrant 介绍（未实测）](03-Qdrant介绍.md)。
