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
        if self.tool is None:
            cur = getattr(system.tools, "CurrentTool", None)
            holder = f"（当前占用 CurrentTool={cur.GetType().Name if cur is not None else 'None'}）" if cur is not None else ""
            raise BatchRayTraceError(f"OpenBatchRayTrace 返回 None{holder}，请先 Close() / close-tool 或 release 后重试")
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
        raise BatchRayTraceError(
            "ZOS-API IBatchRayTrace 无 Wavelengths 属性；请使用 tool.CreateNormUnpol / CreateDirectUnpol / SingleRayNormUnpol"
        )

    def set_ray_count(self, count):
        raise BatchRayTraceError(
            "ZOS-API IBatchRayTrace 无 RaysPerWavelength 属性；请使用 tool.CreateNormUnpol(max_rays, ...) / CreateDirectUnpol(max_rays, ...)"
        )

    def set_detector(self, detector_name):
        raise BatchRayTraceError(
            "ZOS-API IBatchRayTrace 无 Detector 属性；请指定目标面号 toSurface"
        )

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
