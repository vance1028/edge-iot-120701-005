# 染液定标站的旁路取样与换批

合成现场使用本地独立设备进程。用 Node.js 22.14.0，无第三方依赖。可在不同终端分别启动两类设备，测试会开独立进程直接读取、写入、观测和复位。

```text
npm run probe -- old-color 7660
npm run probe -- spectral 7661
npm run serve        # 台架服务，见下
npm test
```

`data/site.json` 为场地与设备表，`data/workday.json` 为班次观测和业务来件，`data/samples.json` 保存小块合成原码。设备启动采用设备表静态值，不重放交班记录。各接口与时间字段见《接线》。

| 设备 | 协议 | 字段顺序 | 能力 |
| --- | --- | --- | --- |
| old-color | tcp | 出口号、平均色值、积分秒数、标尺号 | 读取与观测 |
| spectral | http | 出口号、色值一低高、色值二低高 | 读取与观测 |
| pump | tcp | 阀位请求、实际阀位、流速下上界、命令号 | 可配置 |
| scale | http | 杯号、重量毫升等效、出口、装样标志、查验号 | 读取与观测 |
| bench | http | 试头号、校准批、实领毫升、签收号 | 可配置 |

## 合成台架服务

`bench/server.mjs` 把上面五台设备串成一条换批—取样—标定—交接的流程，`bench/model.mjs` 负责不碰网络的纯计算，`bench/walkthrough.mjs` 是命令行版走查。

```text
# 先分别启动设备，拿到各自动态端口
npm run probe -- pump 0
npm run probe -- scale 0
npm run probe -- bench 0

# 把端口交给台架服务（数组形式；BENCH_PORTS 或第五个参数）
npm run serve -- 0 data/site.json data/workday.json data/samples.json pump:PORTA,scale:PORTB,bench:PORTC
# 或一次走查并驱动阀台
npm run bench -- small pump:PORTA,scale:PORTB,bench:PORTC
```

不带设备端口时只打印来源与交接结论，不驱动阀台。

| 接口 | 作用 |
| --- | --- |
| `GET /health` | 服务与清线几何（`guaranteedClearMl`、实际来液时刻） |
| `GET /handoff` | 可交给检测人员的批次、标尺，及已领取旧批的留存 |
| `GET /arrival` | 换液工单、实际阀位见证、清线时刻与过渡窗 |
| `GET /separability` | 旧头平均值为何分不开过渡段、新头有效区间口径 |
| `GET /blocks` | 原码小块按编号保留，过渡块标 `transition` |
| `GET /collect/options` | 小样纯度证明 vs 整容器服务证明，及截止前是否可行 |
| `POST /bypass/plan` | 旁路取样最快清线证明，以及它从校准杯份额里扣掉多少 |
| `POST /cup/layout` | 由清线位置判杯格；误差覆盖格留验、之后才可校准 |
| `POST /cup/read` | 只用量杯回读定位清线（杯号、出口必须对） |
| `POST /cup/hold` | 样杯持有时间加探头标定误差是否超限 |
| `GET /transition/custody` | 过渡段留存，独立已合格试头可领取当时结果 |
| `POST /ledger/allocate` | 同一段来液不得既取样又留杯，重叠即拒 |
| `POST /operate/collect` | 提交新批来件：驱动阀台、核对实测回读、领取标定 |
| `POST /operate/head` | 同一工作台接新传感头工单，说明换批后可用的标尺 |

要点：新批真正来液以泵的实际阀位为准，清线时钟从那一刻起算；`relay` 采样按设备/重启号/序号去重；重连补来的老颜色值不抢新批首个已达值；过渡段保留待验，不并入任何一批。
