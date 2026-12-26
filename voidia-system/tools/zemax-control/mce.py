"""多配置编辑器
封装 Multi-Config Editor (MCE) 操作。
"""


class MultiConfigError(Exception):
    """多配置异常"""
    pass


class MultiConfigEditor:
    """多配置编辑器"""

    def __init__(self, system):
        self.system = system
        self.mce = system.mce
        self._mce_type = self.mce.GetType()

    @property
    def config_count(self):
        """配置数量"""
        return self.mce.NumberOfConfigurations

    @property
    def operand_count(self):
        """多配置操作数数量"""
        return self.mce.NumberOfOperands

    def get_operand(self, index):
        """获取指定行操作数（1 基）"""
        try:
            op = self.mce.GetOperandAt(index)
            return {"index": index, "type": str(getattr(op, "TypeName", None) or getattr(op, "Type", ""))}
        except Exception as e:
            raise MultiConfigError(f"获取操作数失败: {e}")

    def get_config(self, index):
        raise MultiConfigError(
            "ZOS-API IMultiConfigEditor 无 GetConfig()；请使用 get_operand(row) 或直接访问 system.mce.GetOperandAt(row).GetOperandCell(config_index)"
        )

    def set_config_active(self, index, active=True):
        raise MultiConfigError(
            "ZOS-API IMultiConfigEditor 无 Config.Active；请直接调用 system.mce.SetCurrentConfiguration(config_index)"
        )

    def add_config(self, with_pickups=False):
        """
        添加配置

        Returns:
            新配置数量
        """
        try:
            self.mce.AddConfiguration(bool(with_pickups))
            return int(self.config_count)
        except Exception as e:
            raise MultiConfigError(f"添加配置失败: {e}")

    def delete_config(self, index):
        """
        删除配置（1 基）

        Args:
            index: 配置行号

        Returns:
            是否成功
        """
        try:
            return bool(self.mce.DeleteConfiguration(index))
        except Exception as e:
            raise MultiConfigError(f"删除配置失败: {e}")

    def set_config_value(self, config_index, surface_num, parameter, value):
        raise MultiConfigError(
            "ZOS-API IMultiConfigEditor 无 SetSurfaceValue()；请使用 system.mce.GetOperandAt(row).GetOperandCell(config_index).DoubleValue"
        )

    def get_config_value(self, config_index, surface_num, parameter):
        raise MultiConfigError(
            "ZOS-API IMultiConfigEditor 无 GetSurfaceValue()；请使用 system.mce.GetOperandAt(row).GetOperandCell(config_index).DoubleValue"
        )

    def close(self):
        """MCE 在 ZOS-API 中无 Close 方法（保留空实现兼容 finally 调用）"""
        return None


class MultiConfigManager:
    """多配置管理器"""

    def __init__(self, system):
        self.system = system

    def get_editor(self):
        """获取编辑器"""
        return MultiConfigEditor(self.system)

    def create_config(self):
        """创建新配置"""
        editor = self.get_editor()
        try:
            return editor.add_config()
        finally:
            editor.close()
