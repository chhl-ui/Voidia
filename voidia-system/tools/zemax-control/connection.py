"""Zemax API 连接管理
负责与已运行的 OpticStudio 建立并维护 ZOS-API 连接。
"""

import os
import clr
import System
from System import Reflection

from .system import ZemaxSystem


class ZemaxConnectionError(Exception):
    """Zemax 连接异常"""
    pass


class ZemaxConnection:
    """Zemax API 连接管理器"""

    def __init__(self, zos_path=None):
        """
        初始化连接管理器

        Args:
            zos_path: Zemax 安装路径，默认自动检测
        """
        self.zos_path = zos_path or self._detect_zos_path()
        self.app = None
        self.connected = False
        self.mode = None
        self.instance_id = 0
        self.version = None
        self.license_status = None

    def _detect_zos_path(self):
        """自动检测 Zemax 安装路径"""
        candidates = [
            r"D:\Program Files\ANSYS Inc\v261\Zemax OpticStudio",
            r"C:\Program Files\Zemax OpticStudio",
            r"C:\Program Files\ANSYS Inc\v261\Zemax OpticStudio",
        ]
        for path in candidates:
            if os.path.exists(path):
                return path
        raise ZemaxConnectionError("未找到 Zemax 安装路径，请手动指定 zos_path")

    def _load_assemblies(self):
        """加载 ZOS-API 程序集"""
        try:
            # 加载 ZOSAPI_Interfaces (SystemType 枚举在此)
            iface_path = os.path.join(self.zos_path, "ZOSAPI_Interfaces.dll")
            self.iface_assembly = Reflection.Assembly.LoadFrom(iface_path)
            self.system_type_enum = self.iface_assembly.GetType("ZOSAPI.SystemType")

            # 加载 ZOSAPI
            dll_path = os.path.join(self.zos_path, "ZOSAPI.dll")
            self.assembly = Reflection.Assembly.LoadFrom(dll_path)
            self.conn_type = self.assembly.GetType("ZOSAPI.ZOSAPI_Connection")

            return True
        except Exception as e:
            raise ZemaxConnectionError(f"程序集加载失败: {e}")

    def connect(self, mode="standalone", instance_id=0):
        """建立连接

        Args:
            mode: "standalone"（后台无头实例）或 "extension"（挂接已开 GUI 的 Interactive Extension）
            instance_id: extension 模式下的实例 ID，0 为自动选择
        """
        if mode not in ("standalone", "extension"):
            raise ZemaxConnectionError(f"不支持的连接模式: {mode}（仅允许 standalone / extension）")
        self._load_assemblies()

        try:
            conn = System.Activator.CreateInstance(self.conn_type)
            if mode == "extension":
                self.app = conn.ConnectAsExtension(int(instance_id))
            else:
                self.app = conn.CreateNewApplication()
            if self.app is None:
                hint = (
                    "请先在 OpticStudio 菜单开启 Programming -> Interactive Extension"
                    if mode == "extension"
                    else "无法创建 OpticStudio Standalone 实例（请检查许可或并发实例上限）"
                )
                raise ZemaxConnectionError(hint)

            self.connected = True
            self.mode = mode
            self.instance_id = int(instance_id)
            # 用反射获取实际属性
            props = self.app.GetType().GetProperties()
            for p in props:
                try:
                    val = p.GetValue(self.app)
                    lname = p.Name.lower()
                    if lname in ("version", "opticstudioversion", "zemaxversionmajor"):
                        if lname != "zemaxversionmajor" or self.version is None:
                            self.version = str(val)
                    if lname == "licensestatus":
                        self.license_status = str(val)
                except Exception:
                    pass
            try:
                if hasattr(self.app, "IsValidLicenseForAPI") and not bool(self.app.IsValidLicenseForAPI):
                    detail = getattr(self.app, "InitializationStatusMessage", "")
                    raise ZemaxConnectionError(f"ZOS-API 许可校验未通过: {detail or self.license_status}")
            except ZemaxConnectionError:
                self.disconnect()
                raise
            except Exception:
                pass

            return {
                "connected": True,
                "mode": self.mode,
                "instance_id": self.instance_id,
                "version": str(self.version) if self.version is not None else None,
                "license": str(self.license_status) if self.license_status is not None else None,
                "path": self.zos_path,
            }
        except ZemaxConnectionError:
            self.connected = False
            raise
        except Exception as e:
            self.connected = False
            raise ZemaxConnectionError(f"连接失败 ({mode}): {e}")

    def disconnect(self):
        """断开连接（standalone 优雅退出自身实例；extension 绝不关闭用户 GUI）"""
        if self.app is not None:
            if self.mode == "standalone":
                try:
                    if hasattr(self.app, "CloseApplication"):
                        self.app.CloseApplication()
                except Exception:
                    pass
            try:
                if hasattr(self.app, "FinalRelease"):
                    self.app.FinalRelease()
            except Exception:
                pass
        self.app = None
        self.connected = False
        self.mode = None

    def primary_system(self):
        """获取当前主光学系统（extension 与 standalone 均可用）"""
        if not self.connected or self.app is None:
            raise ZemaxConnectionError("未连接 Zemax")
        try:
            sys_obj = self.app.PrimarySystem
            if sys_obj is None:
                return None
            return ZemaxSystem(self, sys_obj)
        except Exception as e:
            raise ZemaxConnectionError(f"获取主系统失败: {e}")

    def is_connected(self):
        """是否已连接"""
        return self.connected

    def get_systems(self):
        """获取所有已打开的系统"""
        if not self.connected:
            raise ZemaxConnectionError("未连接 Zemax")

        try:
            systems = self.app.Systems
            return [ZemaxSystem(self, system) for system in systems]
        except Exception as e:
            raise ZemaxConnectionError(f"获取系统列表失败: {e}")

    def create_new_system(self, mode="Sequential"):
        """创建新光学系统

        Args:
            mode: 系统类型，"Sequential" 或 "NonSequential"

        Returns:
            ZemaxSystem 对象
        """
        if not self.connected:
            raise ZemaxConnectionError("未连接 Zemax")

        try:
            system_type = System.Enum.Parse(self.system_type_enum, mode)
            system = self.app.CreateNewSystem(system_type)
            return ZemaxSystem(self, system)
        except Exception as e:
            raise ZemaxConnectionError(f"创建系统失败: {e}")

    def load_system(self, path):
        """加载现有光学系统

        Args:
            path: 镜头文件路径 (.zmx)

        Returns:
            ZemaxSystem 对象
        """
        if not self.connected:
            raise ZemaxConnectionError("未连接 Zemax")

        try:
            system = self.app.LoadNewSystem(path)
            return ZemaxSystem(self, system)
        except Exception as e:
            raise ZemaxConnectionError(f"加载系统失败: {e}")
