# Fifty-document authored demonstration corpus

The active `runbooks/` directory contains 50 authored Chinese demonstration
runbooks: the unchanged original six plus 44 additions dated 2026-12-28. They
describe hypothetical test systems, not verified incidents, vendor documentation
or operational instructions for this repository's deployment. Every document has
scope, collection items, three diagnostic steps, operation conditions, recovery
checks and related-document links. Command names and error strings are diagnostic
examples, not executed actions.

The current parser produces 450 chunks, including 150 step chunks and 350 eligible
body candidates. No chunk exceeds the character budget. Tokenizer limits and
embedding inference have not yet been checked for the expanded corpus. Files have
not yet been imported into the database or embedded. File-backed keyword search
loads the expanded set; persisted vector/hybrid search still uses the previously
imported corpus until explicitly refreshed.

## Catalog

| Group | ID | Document |
| --- | --- | --- |
| Application | RB-PAY-001 | [支付接口 5xx 排障](../runbooks/payment-5xx.md) |
| Application | RB-ORDER-001 | [订单接口响应慢](../runbooks/order-api-slow.md) |
| Application | RB-APP-001 | [应用线程池队列饱和](../runbooks/application-thread-pool.md) |
| Application | RB-APP-002 | [应用内存持续增长](../runbooks/application-memory-leak.md) |
| Application | RB-APP-003 | [垃圾回收暂停过长](../runbooks/application-gc-pauses.md) |
| Application | RB-APP-004 | [Node事件循环阻塞](../runbooks/application-event-loop.md) |
| Application | RB-APP-005 | [下游调用重试放大](../runbooks/application-retry-amplification.md) |
| Application | RB-APP-006 | [业务写入结果不明与重复请求](../runbooks/application-write-uncertain.md) |
| Database | RB-DB-001 | [数据库连接池耗尽](../runbooks/database-pool-exhausted.md) |
| Database | RB-DB-002 | [PostgreSQL查询执行变慢](../runbooks/postgres-slow-query.md) |
| Database | RB-DB-003 | [PostgreSQL锁等待](../runbooks/postgres-lock-wait.md) |
| Database | RB-DB-004 | [PostgreSQL事务死锁](../runbooks/postgres-deadlock.md) |
| Database | RB-DB-005 | [PostgreSQL长事务与清理滞后](../runbooks/postgres-long-transaction.md) |
| Database | RB-DB-006 | [PostgreSQL只读副本数据滞后](../runbooks/postgres-replication-lag.md) |
| Database | RB-DB-007 | [PostgreSQL存储读写延迟](../runbooks/postgres-io-latency.md) |
| Database | RB-DB-008 | [PostgreSQL WAL保留增长](../runbooks/postgres-wal-retention.md) |
| Cache | RB-REDIS-001 | [Redis 连接超时](../runbooks/redis-timeout.md) |
| Cache | RB-REDIS-002 | [Redis热点键访问集中](../runbooks/redis-hot-key.md) |
| Cache | RB-REDIS-003 | [Redis大键与慢命令](../runbooks/redis-big-key.md) |
| Cache | RB-REDIS-004 | [Redis内存淘汰与写入拒绝](../runbooks/redis-memory-eviction.md) |
| Cache | RB-REDIS-005 | [缓存集中失效与回源激增](../runbooks/redis-cache-stampede.md) |
| Cache | RB-REDIS-006 | [不存在数据的缓存穿透](../runbooks/redis-cache-penetration.md) |
| Messaging | RB-MQ-001 | [Kafka消费积压](../runbooks/kafka-consumer-lag.md) |
| Messaging | RB-MQ-002 | [Kafka消费者组频繁重平衡](../runbooks/kafka-rebalance.md) |
| Messaging | RB-MQ-003 | [消息重复消费](../runbooks/message-duplicate.md) |
| Messaging | RB-MQ-004 | [无法处理的消息反复重试](../runbooks/message-poison.md) |
| Messaging | RB-MQ-005 | [消息顺序与分区键](../runbooks/message-ordering.md) |
| Messaging | RB-MQ-006 | [Kafka生产发送超时](../runbooks/kafka-producer-timeout.md) |
| Network | RB-NET-001 | [服务名称解析失败](../runbooks/dns-resolution.md) |
| Network | RB-NET-002 | [TLS证书校验失败](../runbooks/tls-certificate.md) |
| Network | RB-NET-003 | [TCP连接拒绝与超时](../runbooks/tcp-connectivity.md) |
| Network | RB-NET-004 | [反向代理等待上游超时](../runbooks/proxy-upstream-timeout.md) |
| Network | RB-NET-005 | [接口限流返回429](../runbooks/http-rate-limit.md) |
| Network | RB-NET-006 | [浏览器跨来源请求失败](../runbooks/browser-cors.md) |
| Network | RB-NET-007 | [服务发现端点陈旧](../runbooks/service-discovery-stale.md) |
| Network | RB-NET-008 | [出站连接与临时端口耗尽](../runbooks/outbound-port-exhaustion.md) |
| Host/container | RB-HOST-001 | [磁盘空间不足](../runbooks/disk-full.md) |
| Host/container | RB-HOST-002 | [容器内存不足终止](../runbooks/container-oom.md) |
| Host/container | RB-HOST-003 | [容器CPU限额节流](../runbooks/container-cpu-throttling.md) |
| Host/container | RB-HOST-004 | [进程文件描述符不足](../runbooks/file-descriptor-limit.md) |
| Host/container | RB-HOST-005 | [容器反复重启](../runbooks/container-crashloop.md) |
| Host/container | RB-HOST-006 | [容器镜像拉取失败](../runbooks/container-image-pull.md) |
| Host/container | RB-HOST-007 | [挂载卷只读与权限错误](../runbooks/container-volume-permission.md) |
| Host/container | RB-HOST-008 | [系统时钟偏差](../runbooks/clock-skew.md) |
| Deployment | RB-DEPLOY-001 | [服务发布后异常](../runbooks/deployment-errors.md) |
| Deployment | RB-DEPLOY-002 | [运行配置缺失与环境漂移](../runbooks/configuration-drift.md) |
| Deployment | RB-DEPLOY-003 | [消息与接口Schema不兼容](../runbooks/schema-compatibility.md) |
| Deployment | RB-DEPLOY-004 | [健康探针配置不当](../runbooks/health-probe.md) |
| Deployment | RB-DEPLOY-005 | [凭据轮换后依赖认证失败](../runbooks/credential-rotation.md) |
| Deployment | RB-DEPLOY-006 | [滚动发布连接排空失败](../runbooks/graceful-shutdown.md) |

## Evaluation boundary

Preserve [the v1 source baseline](corpus-v1.md), original labels and result files.
The active additions intentionally create related distractors and multi-document
dependencies. Do not interpret passing structural tests as retrieval quality or
answer accuracy. A generic phrase can match an unrelated question: the expanded
keyword test records “蓝牙耳机无法配对” matching “无法”, not semantic support.

The historical Kafka negative query is now covered by RB-MQ-002. It must not keep
its `no_evidence` label in an expanded-corpus evaluation. Prepare a new reviewed
80–100-question suite, label relevant chunks before observing rankings, adapt the
versioned evaluator, and separately report old-scene regression and new subjects.
Then import and embed serially and freeze actual database/model inputs before
running a new comparison. `retrieval:eval` defaults to six-file v1;
`retrieval:eval --version v2` selects 100 questions and 50 documents. Expanded
database import and embedding remain prerequisites. File checks and synthetic
tests do not establish completion of the 50-document experiment.
