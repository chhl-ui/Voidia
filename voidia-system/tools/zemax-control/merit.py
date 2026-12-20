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
            index: 操作数索引（从 0 开始）

        Returns:
            操作数信息
        """
        try:
            operand = self.mfe.GetOperandAt(index)
            return {
                "index": index,
                "type": operand.Type,
                "value": operand.Value,
                "target": operand.Target,
                "weight": operand.Weight,
            }
        except Exception as e:
            raise MeritFunctionError(f"获取操作数失败: {e}")

    def set_operand(self, index, value, target=None, weight=1.0):
        """
        设置操作数

        Args:
            index: 操作数索引
            value: 当前值
            target: 目标值
            weight: 权重

        Returns:
            是否成功
        """
        try:
            operand = self.mfe.GetOperand(index)
            operand.Value = value
            if target is not None:
                operand.Target = target
            operand.Weight = weight
            return True
        except Exception as e:
            raise MeritFunctionError(f"设置操作数失败: {e}")

    def add_operand(self, operand_type, **kwargs):
        """
        添加操作数

        Args:
            operand_type: 操作数类型
            **kwargs: 操作数参数

        Returns:
            操作数索引
        """
        try:
            # 创建操作数
            operand = self.mfe.AddOperand(operand_type)
            for key, value in kwargs.items():
                if hasattr(operand, key):
                    setattr(operand, key, value)
            return self.operand_count - 1
        except Exception as e:
            raise MeritFunctionError(f"添加操作数失败: {e}")

    def delete_operand(self, index):
        """
        删除操作数

        Args:
            index: 操作数索引

        Returns:
            是否成功
        """
        try:
            self.mfe.DeleteOperand(index)
            return True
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
            return self.mfe.Calculate()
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
        """关闭编辑器"""
        try:
            self.mfe.Close()
        except:
            pass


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
