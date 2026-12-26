"""评价函数编辑器
封装 Merit Function Editor (MFE) 操作。
"""


class MeritFunctionError(Exception):
    """评价函数异常"""
    pass


class MeritFunctionEditor:
    """评价函数编辑器"""

    def __init__(self, system):
        self.system = system
        self.mfe = system.mfe
        self._mfe_type = self.mfe.GetType()

    @property
    def operand_count(self):
        """操作数数量"""
        return self.mfe.NumberOfOperands


    def get_operand(self, index):
        """
        获取操作数

        Args:
            index: 操作数行号（ZOS-API 为 1 基：1..NumberOfOperands）

        Returns:
            操作数信息
        """
        try:
            operand = self.mfe.GetOperandAt(index)
            return {
                "index": index,
                "type": str(getattr(operand, "TypeName", None) or operand.Type),
                "value": operand.Value,
                "target": operand.Target,
                "weight": operand.Weight,
            }
        except Exception as e:
            raise MeritFunctionError(f"获取操作数失败: {e}")

    def set_operand(self, index, value=None, target=None, weight=None):
        """
        设置操作数（注：ZOS-API 中 IMFERow.Value 为只读计算值，不可写入）

        Args:
            index: 操作数行号（1 基）
            value: 保留兼容参数；传入非 None 时显式拒绝（只读字段）
            target: 目标值
            weight: 权重

        Returns:
            是否成功
        """
        try:
            if value is not None:
                raise MeritFunctionError("IMFERow.Value 在 ZOS-API 中为只读计算值，请设置 target / weight")
            operand = self.mfe.GetOperandAt(index)
            if target is not None:
                operand.Target = target
            if weight is not None:
                operand.Weight = weight
            return True
        except MeritFunctionError:
            raise
        except Exception as e:
            raise MeritFunctionError(f"设置操作数失败: {e}")

    def add_operand(self, operand_type=None, **kwargs):
        """
        添加操作数（ZOS-API AddOperand() 无参，再用 ChangeType 设定操作数类型）

        Args:
            operand_type: MeritOperandType 枚举名或值，如 "EFFL" / "EFLX" / "MXSD"
            **kwargs: 可写属性，如 Target=50.0, Weight=1.0（兼容小写 target/weight）

        Returns:
            新操作数 1 基行号
        """
        try:
            operand = self.mfe.AddOperand()
            if operand_type is not None:
                if isinstance(operand_type, str):
                    import System
                    enum_type = operand.GetType().GetProperty("Type").PropertyType
                    parsed = System.Enum.Parse(enum_type, operand_type)
                    operand.ChangeType(parsed)
                else:
                    operand.ChangeType(operand_type)
            aliases = {"target": "Target", "weight": "Weight", "is_active": "IsActive"}
            for key, value in kwargs.items():
                attr = aliases.get(key, key)
                if attr == "Value":
                    raise MeritFunctionError("IMFERow.Value 在 ZOS-API 中为只读计算值")
                if hasattr(operand, attr):
                    setattr(operand, attr, value)
            return int(self.operand_count)
        except MeritFunctionError:
            raise
        except Exception as e:
            raise MeritFunctionError(f"添加操作数失败: {e}")

    def delete_operand(self, index):
        """
        删除操作数

        Args:
            index: 操作数行号（1 基）

        Returns:
            是否成功
        """
        try:
            return bool(self.mfe.RemoveOperandAt(index))
        except Exception as e:
            raise MeritFunctionError(f"删除操作数失败: {e}")

    def clear_all(self):
        """清空所有操作数"""
        try:
            self.mfe.DeleteAllRows()
            return True
        except Exception as e:
            raise MeritFunctionError(f"清空评价函数失败: {e}")

    def calculate(self):
        """计算评价函数"""
        try:
            return float(self.mfe.CalculateMeritFunction())
        except Exception as e:
            raise MeritFunctionError(f"计算评价函数失败: {e}")

    def auto_generate(self, optimization_type="dls"):
        """
        自动生成评价函数（通过 SEQOptimizationWizard.Apply）

        Args:
            optimization_type: 优化类型

        Returns:
            操作数数量
        """
        try:
            wizard = self.mfe.SEQOptimizationWizard
            wizard.Apply()
            return self.operand_count
        except Exception as e:
            raise MeritFunctionError(f"自动生成评价函数失败: {e}")


    def close(self):
        """MFE 在 ZOS-API 中无 Close 方法（保留空实现兼容 finally 调用）"""
        return None


class MeritFunctionManager:
    """评价函数管理器"""

    def __init__(self, system):
        self.system = system

    def get_editor(self):
        """获取评价函数编辑器"""
        return MeritFunctionEditor(self.system)

    def create_simple_merit(self, center_wavelength=1.0, num_fields=1, num_rays=3):
        """
        创建简单评价函数

        Args:
            center_wavelength: 中心波长
            num_fields: 视场数
            num_rays: 光线数

        Returns:
            操作数数量
        """
        editor = self.get_editor()
        try:
            editor.clear_all()
            return editor.auto_generate("dls")
        finally:
            editor.close()
