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
        return self.mce.NumberOfRows

    def get_config(self, index):
        """
        获取配置

        Args:
            index: 配置索引

        Returns:
            配置信息
        """
        try:
            config = self.mce.GetConfig(index)
            return {
                "index": index,
                "name": config.Name,
                "active": config.Active,
            }
        except Exception as e:
            raise MultiConfigError(f"获取配置失败: {e}")

    def set_config_active(self, index, active=True):
        """
        设置活动配置

        Args:
            index: 配置索引
            active: 是否活动

        Returns:
            是否成功
        """
        try:
            config = self.mce.GetConfig(index)
            config.Active = active
            return True
        except Exception as e:
            raise MultiConfigError(f"设置活动配置失败: {e}")

    def add_config(self):
        """
        添加配置

        Returns:
            新配置索引
        """
        try:
            self.mce.AddConfig()
            return self.config_count - 1
        except Exception as e:
            raise MultiConfigError(f"添加配置失败: {e}")

    def delete_config(self, index):
        """
        删除配置

        Args:
            index: 配置索引

        Returns:
            是否成功
        """
        try:
            self.mce.DeleteConfig(index)
            return True
        except Exception as e:
            raise MultiConfigError(f"删除配置失败: {e}")

    def set_config_value(self, config_index, surface_num, parameter, value):
        """
        设置配置值

        Args:
            config_index: 配置索引
            surface_num: 面号
            parameter: 参数名
            value: 值

        Returns:
            是否成功
        """
        try:
            config = self.mce.GetConfig(config_index)
            config.SetSurfaceValue(surface_num, parameter, value)
            return True
        except Exception as e:
            raise MultiConfigError(f"设置配置值失败: {e}")

    def get_config_value(self, config_index, surface_num, parameter):
        """
        获取配置值

        Args:
            config_index: 配置索引
            surface_num: 面号
            parameter: 参数名

        Returns:
            参数值
        """
        try:
            config = self.mce.GetConfig(config_index)
            return config.GetSurfaceValue(surface_num, parameter)
        except Exception as e:
            raise MultiConfigError(f"获取配置值失败: {e}")

    def close(self):
        """关闭编辑器"""
        try:
            self.mce.Close()
        except:
            pass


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
