"""光学系统管理
封装 Zemax 光学系统的操作，包括系统信息、参数修改、保存等。
"""

import os
from .lde import LensDataEditor


class ZemaxSystem:
    """光学系统封装"""

    def __init__(self, connection, system):
        """
        初始化光学系统

        Args:
            connection: ZemaxConnection 对象
            system: ZOSAPI 系统对象
        """
        self.connection = connection
        self.system = system

    @property
    def system_id(self):
        """系统ID"""
        return self.system.SystemID

    @property
    def system_file(self):
        """系统文件路径"""
        return self.system.SystemFile

    @property
    def system_name(self):
        """系统名称"""
        return self.system.SystemName

    @property
    def mode(self):
        """系统模式"""
        return self.system.Mode

    @property
    def is_non_axial(self):
        """是否非轴对称"""
        return self.system.IsNonAxial

    @property
    def needs_save(self):
        """是否需要保存"""
        return self.system.NeedsSave

    @property
    def lde(self):
        """镜头数据编辑器"""
        return LensDataEditor(self.connection, self.system.LDE)

    @property
    def system_data(self):
        """系统数据"""
        return self.system.SystemData

    @property
    def analyses(self):
        """分析管理器"""
        return self.system.Analyses

    @property
    def mfe(self):
        """评价函数编辑器"""
        return self.system.MFE

    @property
    def nce(self):
        """非序列编辑器"""
        return self.system.NCE

    @property
    def tde(self):
        """公差数据编辑器"""
        return self.system.TDE

    @property
    def mce(self):
        """多配置编辑器"""
        return self.system.MCE

    @property
    def tools(self):
        """工具"""
        return self.system.Tools

    def save(self):
        """保存系统"""
        try:
            self.system.Save()
            return True
        except Exception as e:
            raise Exception(f"保存系统失败: {e}")

    def save_as(self, path):
        """另存为

        Args:
            path: 保存路径
        """
        try:
            self.system.SaveAs(path)
            return True
        except Exception as e:
            raise Exception(f"另存为失败: {e}")

    def close(self, save=False):
        """关闭系统（默认不静默保存，防止只读查看样例镜头时误写盘）"""
        try:
            # IOpticalSystem.Close 需要 saveIfNeeded 参数
            self.system.Close(bool(save))
            return True
        except Exception as e:
            raise Exception(f"关闭系统失败: {e}")

    def get_info(self):
        """获取系统信息（纯 JSON 可序列化类型）"""
        return {
            "system_id": int(self.system_id),
            "system_file": str(self.system_file) if self.system_file is not None else "",
            "system_name": str(self.system_name) if self.system_name is not None else "",
            "mode": str(self.mode),
            "is_non_axial": bool(self.is_non_axial),
            "needs_save": bool(self.needs_save),
            "lde_rows": int(self.lde.number_of_rows),
        }

    def get_lde_summary(self, max_rows=100):
        """获取 LDE 表面紧凑表格摘要（0 为 Object 面，末行为 Image 面）"""
        lde = self.system.LDE
        total = int(lde.NumberOfRows)
        limit = min(total, max(1, int(max_rows)))
        surfaces = []
        for idx in range(limit):
            s = lde.GetSurfaceAt(idx)
            try:
                comment = str(getattr(s, "Comment", "") or "")
            except Exception:
                comment = ""
            try:
                conic = float(s.Conic)
            except Exception:
                conic = 0.0
            surfaces.append({
                "row": idx,
                "type": str(getattr(s, "TypeName", None) or getattr(s, "Type", "")),
                "comment": comment,
                "radius": float(s.Radius),
                "thickness": float(s.Thickness),
                "glass": str(s.Material or ""),
                "semi_diameter": float(s.SemiDiameter),
                "conic": conic,
            })
        return {
            "total_rows": total,
            "truncated": total > limit,
            "surfaces": surfaces,
        }

    def get_mfe_summary(self, max_rows=100):
        """获取 MFE 评价函数操作数紧凑摘要"""
        mfe = self.system.MFE
        total = int(mfe.NumberOfOperands)
        limit = min(total, max(0, int(max_rows)))
        operands = []
        for idx in range(1, limit + 1):
            try:
                op = mfe.GetOperandAt(idx)
                operands.append({
                    "row": idx,
                    "type": str(getattr(op, "TypeName", None) or getattr(op, "Type", "")),
                    "target": float(op.Target),
                    "weight": float(op.Weight),
                    "value": float(op.Value),
                })
            except Exception:
                break
        return {
            "total_operands": total,
            "truncated": total > limit,
            "operands": operands,
        }
