---
layout: single
title: "30MB/s 的幽灵写入：一个缺少 LC_UUID 的二进制如何拖垮 nehelper"
date: 2026-12-10 20:30:00 +0800
author_profile: true
categories: blog
tags: [macos, nehelper, network-extension, lc-uuid, debugging, go]
excerpt: "硬盘持续 30MB/s 写入、nehelper 100% CPU 空转一整天、系统日志每秒两万行——根因是一个 Go 编译的代理内核缺少 LC_UUID，撞上了 macOS 的本地网络隐私控制。"
---

先交代一下环境：主力机是一台 MacBook Pro 14（Mac15,6），Apple M3 Pro，12 核（6 个性能核 + 6 个能效核），18GB 统一内存，系统是 macOS 27.0.1（Darwin 27.0.0）。系统盘 926GB，当时已经用了 89%。

某天打开活动监视器，发现磁盘写入稳定在 30MB/s。

不是峰值，不是某个大文件拷贝完就停，而是持续、稳定、波形几乎水平的一条线。30MB/s 意味着一天 2.5TB，对一块 SSD 来说不是能长期无视的数字。更要命的是我只开了一些常规应用——浏览器、编辑器、聊天软件，没有任何东西看起来像在写盘。

于是开始排查。

## 第一轮：排除常见嫌疑

先看整体。`iostat` 确认是系统盘 `disk0`：

```
KB/t  tps  MB/s
47.47  629 29.18
48.55  581 27.58
```

每秒 600 次左右的小块写入，平均每次 48KB。这个模式不像大文件拷贝（那会是低 tps、高 KB/t），而像大量小记录。

按经验逐个排除：

- **Time Machine**：`tmutil status` 显示 `Running = 0`，没有备份在跑。
- **内存交换**：`vm_stat` 采样两次，`Pageouts` 增量为 0；swap 文件也没有增长。
- **Spotlight**：`mdutil -s /` 是正常的 `Indexing enabled`，不是重建状态；`mds_stores` 的 CPU 只有个位数。
- **APFS 快照**：`diskutil apfs listSnapshots` 为空，没有本地快照在生成。
- **Docker / 虚拟机**：没在运行。
- **用户空间进程**：用 `libproc` 的 `proc_pid_rusage` 逐个读进程的 `ri_diskio_byteswritten`，6 秒内所有用户进程加起来不到 0.2MB。

换句话说，写入不来自任何一个我能看到的用户进程。这是一个重要信号：要么是 root 进程，要么写入方式绕过了常规的进程 I/O 统计。

## 第二轮：抓到真正的写者

`fs_usage` 需要 root，而当时的环境里 `sudo` 拿不到 TTY。最后用 `osascript` 走图形授权，抓了 12000 行系统调用：

```sh
fs_usage -w -f filesys 2>&1 | head -12000 > /tmp/fsu.txt
```

12000 行只覆盖了 **0.16 秒**——系统调用的密度高得离谱。其中 75 条是 `WrData`，全部来自 `nehelper`，全部写向同一类路径：

```
WrData  B=0x10000 (64KB)  .../TemporaryItems/NSIRD_nehelper_8xBacz/com.apple.networkextension.uuidcache.plist
WrData  B=0x10000 (64KB)  .../TemporaryItems/NSIRD_nehelper_WZHU8L/...uuidcache.plist
WrData  B=0x10000 (64KB)  .../TemporaryItems/NSIRD_nehelper_sOpdit/...uuidcache.plist
```

每次都写 64KB，而且**每次都用一个全新的随机临时目录**（`NSIRD_nehelper_XXXXXX`），写完就换下一个。

算一下：$67 \times 64\text{KB} \div 0.16\text{s} \approx 26.8\text{ MB/s}$。

和观察到的 30MB/s 几乎完全吻合。

`nehelper` 是 macOS Network Extension 的核心守护进程。它当时在做什么？看日志：

```sh
log stream --style compact | wc -l
# 5 秒 90391 行，约 18000 行/秒
```

日志几乎全是 `nehelper` 在重复同一组消息：

```
Setting UUID cache generation to 502066
Local network allowed by preference for xray-arm64 (a.out), but received prompt. Clearing cached UUIDs and restarting session.
Failed to find a.out using neagent
Caching 0 UUID(s) for a.out
```

`nehelper` 的 CPU 是 106%，已经这样空转了一整天。计数器已经涨到 50 万以上。

循环的逻辑很清楚：

1. 清空 UUID 缓存
2. 把整个 `uuidcache.plist` 重写到新的临时目录
3. 去查某个进程的身份信息
4. 查不到
5. 回到第 1 步

每秒几百轮。64KB × 几百轮 = 每秒数十 MB 的写入。

## 第三轮：为什么查不到身份

关键线索是那个 `a.out`。在日志里，系统用 `a.out` 作为某个可执行文件的标识——这是 Unix 世界默认的输出文件名，通常意味着一个**没有 bundle、没有 Info.plist 的裸二进制**。

当时机器上通过代理上网，代理内核是 `/usr/local/v2rayu/bin/xray-core/xray-arm64`。检查它的 Mach-O 信息：

```sh
codesign -dv /usr/local/v2rayu/bin/xray-core/xray-arm64
# Identifier=a.out
# Signature=adhoc
# Info.plist=not bound
# TeamIdentifier=not set
```

再查它有没有 `LC_UUID`——这是 Mach-O 头里用来唯一标识一次构建的 load command：

```sh
dwarfdump -u /usr/local/v2rayu/bin/xray-core/xray-arm64
# （空）
```

**没有 `LC_UUID`。**

对比一下正常的二进制：

```sh
dwarfdump -u /Applications/Thunder.app/Contents/MacOS/Thunder
# UUID: 7BD5E4AB-...  (x86_64)
# UUID: A32D79C2-...  (arm64)
```

这才是问题的核心。

macOS 从 Sequoia（15）开始收紧**本地网络隐私**：任何进程访问本地网络（包括它自己监听、连接 `127.0.0.1` 的服务），都需要用户授权。系统识别"这是哪个程序"的方式，就是读它的 Mach-O `LC_UUID`。

一个没有 `LC_UUID` 的二进制，系统无法建立稳定的身份。于是 `nehelper` 每次遇到它都判定为"未知"：清缓存、重写、再查、再失败。这个失败循环把 30MB/s 写在了硬盘上，也把 `nehelper` 的 CPU 钉在了 106%。

## 修复：重新编译

Go 工具链的历史问题是：默认的内部链接器不生成 `LC_UUID`（golang/go#68678）。这也解释了为什么很多 Go 写的 CLI 工具、代理内核、容器二进制会踩这个坑。

但有意思的是，我实测用本机的 Go 1.25.6 随便编译一个 hello world，**默认就有 `LC_UUID`**：

```sh
go build -o test .
dwarfdump -u test
# UUID: CA546D2E-482E-3B25-FED6-41FE011FADF3 (arm64)
```

问题出在 Xray 官方 release 的构建参数上。不管它用了什么参数，解决办法很直接：**自己重新编译一份**。

```sh
GOPROXY=https://goproxy.cn,direct \
  go install github.com/xtls/xray-core/main@v1.260327.0
```

注意模块路径是小写的 `xtls`——Go 模块路径大小写敏感，写成 `XTLS` 会报 `version constraints conflict`。

编译出来的二进制：

```sh
dwarfdump -u ~/go/bin/main
# UUID: 1957CAC7-1114-3B6E-DA64-50E61FD2820B (arm64)
```

有 UUID 了。把它替换掉原来的 xray：

```sh
cp /usr/local/v2rayu/bin/xray-core/xray-arm64{,.bak-$(date +%Y%m%d)}
cp ~/go/bin/main /usr/local/v2rayu/bin/xray-core/xray-arm64
```

这里有个容易漏掉的点：V2rayU 的 app bundle **内部还带了一份 xray**，`V2rayU.app/Contents/Resources/bin/xray-core/xray-arm64`。系统扫描 app bundle 时会读到它，同样缺 UUID，同样触发循环。两处都要替换。

替换并重启后，验证日志：

```
Local network allowed ... prompt: 0
```

那个每秒数百次的授权循环彻底消失了。

## 修复后

| 指标 | 修复前 | 修复后 |
|---|---|---|
| `nehelper` CPU | 106% | 0% |
| 系统日志 | 18,000 行/秒 | 正常 |
| `installed apps change` | 50+ 次/秒 | 0 |
| 磁盘写入 | 持续 30MB/s | 正常波动 |

## 遗留：系统本身的 bug

排查过程中还踩到一个**不是用户能修的问题**：即使把缺少 UUID 的二进制全部处理掉，macOS 26/27 的 NetworkExtension 仍会对某些已安装应用（当时是百度网盘，以及一个残留在缓存里的 `a.out` 条目）反复重建 `uuidcache.plist`，每秒几十次。

这是 Apple 的已知问题。本地网络权限的数据不在 TCC 里，`tccutil reset LocalNetwork` 直接失败；Apple 的 TN3179 也明确说了没有受支持的重置方式。运行时删除 `/Library/Preferences/com.apple.networkextension.plist` 会被 `cfprefsd` 在关机时写回，只有从 Recovery Mode 里删除才真正生效。

好在把缺 UUID 的二进制修好之后，这个残留循环的量级已经从 30MB/s 降到个位数，属于可以接受的范围。

## 几条可以带走的经验

1. **`nehelper` 高 CPU + `uuidcache.plist` 频繁写入 = 查二进制有没有 `LC_UUID`。** `dwarfdump -u <binary>` 一行就能确认。
2. **Go 编译的裸二进制是这个坑的重灾区。** 尤其是通过 launchd、代理内核、命令行工具方式运行的程序——它们没有 app bundle，系统只能用 `a.out` 称呼它们。
3. **排查持续写入时，用户态进程 I/O 统计会骗人。** `libproc` 的计数里看不到的写入，可能来自 root 守护进程，也可能来自 mmap 回写。`fs_usage` 才是最终裁判。
4. **修完一个触发点，记得检查同类的第二个。** V2rayU 的 xray 在 `/usr/local` 和 app bundle 里各有一份，两份都缺 UUID。

---

**参考资料**

- [Apple Developer Forums — Local Network Access requires LC_UUID](https://developer.apple.com/forums/thread/761001)
- [golang/go#68678 — Go linker does not emit LC_UUID](https://github.com/golang/go/issues/68678)
- [Homebrew/core#204814 — Docker binary has no UUID](https://github.com/Homebrew/homebrew-core/issues/204814)
- [How to Reset Local Network Privacy on macOS](https://mehmetbaykar.com/posts/how-to-reset-local-network-privacy-on-macos/)
