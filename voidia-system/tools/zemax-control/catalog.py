"""镜头目录和材料目录
封装 Lens Catalogs 和 Materials Catalog 工具。
"""


class CatalogError(Exception):
    """目录异常"""
    pass


class LensCatalogTool:
    """镜头目录工具"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenLensCatalogs()
        if self.tool is None:
            cur = getattr(system.tools, "CurrentTool", None)
            holder = f"（当前占用 CurrentTool={cur.GetType().Name if cur is not None else 'None'}）" if cur is not None else ""
            raise CatalogError(f"OpenLensCatalogs 返回 None{holder}，请先 Close() / close-tool 或 release 后重试")
        self._tool_type = self.tool.GetType()

    @property
    def is_running(self):
        return self.tool.IsRunning

    @property
    def status(self):
        return self.tool.Status

    def get_catalogs(self):
        """获取供应商/目录列表（ZOS-API: GetAllVendors）"""
        try:
            return list(self.tool.GetAllVendors())
        except Exception as e:
            raise CatalogError(f"获取目录失败: {e}")

    def search_lens(self, name=""):
        raise CatalogError(
            "ZOS-API ILensCatalogs 无 Search()；请设置 tool.SelectedVendor 后调用 RunAndWaitForCompletion() 并遍历 tool.MatchingLenses / tool.GetResult(i)"
        )

    def load_lens(self, catalog_name, lens_name):
        raise CatalogError(
            "ZOS-API ILensCatalogs 无 LoadLens()；请通过 tool.GetResult(i).LoadLens() 加载选定镜头"
        )

    def run(self, wait=True):
        """执行"""
        try:
            if wait:
                return self.tool.RunAndWaitForCompletion()
            return self.tool.Run()
        except Exception as e:
            raise CatalogError(f"执行失败: {e}")

    def cancel(self):
        """取消"""
        return self.tool.Cancel()

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class MaterialCatalogTool:
    """材料目录工具"""

    def __init__(self, system):
        self.system = system
        self.tool = system.tools.OpenMaterialsCatalog()
        if self.tool is None:
            cur = getattr(system.tools, "CurrentTool", None)
            holder = f"（当前占用 CurrentTool={cur.GetType().Name if cur is not None else 'None'}）" if cur is not None else ""
            raise CatalogError(f"OpenMaterialsCatalog 返回 None{holder}，请先 Close() / close-tool 或 release 后重试")
        self._tool_type = self.tool.GetType()

    @property
    def is_running(self):
        return self.tool.IsRunning

    @property
    def status(self):
        return self.tool.Status

    def get_materials(self):
        """获取材料列表（ZOS-API: GetAllMaterials）"""
        try:
            return list(self.tool.GetAllMaterials())
        except Exception as e:
            raise CatalogError(f"获取材料失败: {e}")

    def search_material(self, name=""):
        """按名称子串过滤当前材料目录"""
        try:
            q = (name or "").lower()
            mats = list(self.tool.GetAllMaterials())
            return [m for m in mats if q in str(m).lower()]
        except Exception as e:
            raise CatalogError(f"搜索材料失败: {e}")

    def run(self, wait=True):
        """执行"""
        try:
            if wait:
                return self.tool.RunAndWaitForCompletion()
            return self.tool.Run()
        except Exception as e:
            raise CatalogError(f"执行失败: {e}")

    def cancel(self):
        """取消"""
        return self.tool.Cancel()

    def close(self):
        """关闭工具"""
        return self.tool.Close()


class CatalogManager:
    """目录管理器"""

    def __init__(self, system):
        self.system = system

    def get_lens_catalog(self):
        """获取镜头目录工具"""
        return LensCatalogTool(self.system)

    def get_material_catalog(self):
        """获取材料目录工具"""
        return MaterialCatalogTool(self.system)
