# B-Project 权限核对

按[操作路径](../feature-map/README.md)中的编号检索相应的访问记录。每个记录区分 API、可执行角色、限制、证据与验证状态。已有接口可能仅限本人或管理员操作。

<a id="native-rest-transport"></a>
## 请求与授权

根据实际的[服务端路由](../../server/src/routes/)和[共享校验定义](../../packages/shared/src/validators/)核对请求。个人会话、程序调用和设备授权的范围独立。发生冲突时，应先刷新版本并查询原操作结果，避免重复提交。
