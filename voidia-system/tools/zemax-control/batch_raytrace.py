"""批量光线追迹
封装 Batch Ray Trace 工具。
"""


class BatchRayTraceError(Exception):
    """批量光线追迹异常"""
    pass


class BatchRayTraceTool:
    """批量光线追迹工具"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenBatchRayTrace()
        self._tool_type = self.tool.GetType()

    @property
    def is_running(self):
        return self.tool.IsRunning

    @property
    def status(self):
        return self.tool.Status

    @property
    def progress(self):
        return self.tool.Progress

    def set_wavelength(self, wavelength, wavelength_id=None):
        """
        设置波长

        Args:
            wavelength: 波长值
            wavelength_id: 波长 ID

        Returns:
            是否成功
        """
        try:
            self.tool.Wavelengths.Add(wavelength, wavelength_id)
            return True
        except Exception as e:
            raise BatchRayTraceError(f"设置波长失败: {e}")

    def set_ray_count(self, count):
        """设置光线数量"""
        try:
            self.tool.RaysPerWavelength = count
            return True
        except Exception as e:
            raise BatchRayTraceError(f"设置光线数失败: {e}")

    def set_detector(self, detector_name):
        """设置探测器"""
        try:
            self.tool.Detector = detector_name
            return True
        except Exception as e:
            raise BatchRayTraceError(f"设置探测器失败: {e}")

    def run(self, wait=True):
        """
        执行追迹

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
            raise BatchRayTraceError(f"追迹失败: {e}")

    def get_results(self):
        """获取结果"""
        try:
            return self.tool.GetResults()
        except Exception as e:
            raise BatchRayTraceError(f"获取结果失败: {e}")

    def cancel(self):
        """取消"""
        return self.tool.Cancel()

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class BatchRayTraceManager:
    """批量光线追迹管理器"""

    def __init__(self, system):
        self.system = system

    def get_tool(self):
        """获取工具"""
        return BatchRayTraceTool(self.system)

    def quick_trace(self, ray_count=100):
        """快速追迹"""
        tool = self.get_tool()
        try:
            tool.set_ray_count(ray_count)
            return tool.run()
        finally:
            tool.close()
