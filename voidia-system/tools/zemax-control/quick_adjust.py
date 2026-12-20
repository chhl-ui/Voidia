"""快速调整
封装 Quick Adjust 工具。
"""


class QuickAdjustError(Exception):
    """快速调整异常"""
    pass


class QuickAdjustTool:
    """快速调整工具"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenQuickAdjust()
        self._tool_type = self.tool.GetType()

    @property
    def is_running(self):
        return self.tool.IsRunning

    @property
    def status(self):
        return self.tool.Status

    def set_variable(self, surface_num, parameter, value):
        """
        设置变量

        Args:
            surface_num: 面号
            parameter: 参数名
            value: 值

        Returns:
            是否成功
        """
        try:
            self.tool.SetVariable(surface_num, parameter, value)
            return True
        except Exception as e:
            raise QuickAdjustError(f"设置变量失败: {e}")

    def get_variable(self, surface_num, parameter):
        """
        获取变量

        Args:
            surface_num: 面号
            parameter: 参数名

        Returns:
            参数值
        """
        try:
            return self.tool.GetVariable(surface_num, parameter)
        except Exception as e:
            raise QuickAdjustError(f"获取变量失败: {e}")

    def run(self, wait=True):
        """
        执行调整

        Args:
            wait: 是否等待完成

        Returns:
            是否成功
        """
        try:
            if wait:
                return self.tool.RunAndWaitForCompletion()
            return self.tool.Run()
        except Exception as e:
            raise QuickAdjustError(f"调整失败: {e}")

    def cancel(self):
        """取消"""
        return self.tool.Cancel()

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class QuickAdjustManager:
    """快速调整管理器"""

    def __init__(self, system):
        self.system = system

    def get_tool(self):
        """获取工具"""
        return QuickAdjustTool(self.system)

    def quick_adjust(self, surface_num, parameter, value):
        """快速调整"""
        tool = self.get_tool()
        try:
            tool.set_variable(surface_num, parameter, value)
            return tool.run()
        finally:
            tool.close()
