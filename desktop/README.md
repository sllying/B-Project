# B-Project Windows 客户端

可选的桌面端由交互客户端和受限的 CSV 处理程序组成。浏览器工作台可以独立使用。

## 编译

在本地固定磁盘的正常目录中检出源码。构建脚本会拒绝重解析点。当前脚本固定使用以下 x64 工具链。

- Windows PowerShell 5.1 与 .NET Framework 4.8 或更高版本
- Visual Studio 2019 Build Tools，MSVC 14.29.30133
- Windows 10 SDK 10.0.19041.0

从仓库根目录执行以下命令。

```powershell
powershell.exe -NoProfile -File .\desktop\build.ps1
```

输出为 `desktop/bin/BProject.Desktop.exe` 和 `desktop/bin/BProject.CsvWorker.exe`。构建会把处理程序的摘要嵌入客户端，请保持两者同批构建。

## 使用边界

默认构建不签名。内部发行前请用自己的签名证书核对两个程序，并单独配置服务端设备权限和用户绑定。仓库不包含证书、设备身份或登录状态。离线检查代码见 [tests](tests/)。
