"""镜头数据编辑器 (LDE) 操作
封装镜头数据编辑器的常用操作，包括表面增删改、参数读写、变量设置等。
"""

import clr
import System


class LensDataEditor:
    """LDE 封装"""

    def __init__(self, connection, lde):
        """
        初始化 LDE

        Args:
            connection: ZemaxConnection 对象
            lde: ZOSAPI LDE 对象
        """
        self.connection = connection
        self.lde = lde

    @property
    def number_of_rows(self):
        """表面数量"""
        return self.lde.NumberOfRows

    def get_surface_at(self, row):
        """获取指定行表面

        Args:
            row: 行号（ZOS 0 基：0=Object ... NumberOfRows-1）

        Returns:
            表面参数字典
        """
        try:
            surface = self.lde.GetSurfaceAt(row)
            try:
                conic = float(surface.Conic)
            except Exception:
                conic = 0.0
            try:
                comment = str(getattr(surface, "Comment", "") or "")
            except Exception:
                comment = ""
            return {
                "row": row,
                "type": str(getattr(surface, "TypeName", None) or surface.Type),
                "radius": surface.Radius,
                "thickness": surface.Thickness,
                "conic": conic,
                "glass": surface.Material,
                "semi_diameter": surface.SemiDiameter,
                "comment": comment,
            }
        except Exception as e:
            raise Exception(f"获取表面失败: {e}")

    def set_surface(self, row, radius=None, thickness=None, glass=None, semi_diameter=None, conic=None, comment=None):
        """设置表面参数

        Args:
            row: 行号（ZOS 0 基：0=Object ... NumberOfRows-1）
            radius: 曲率半径
            thickness: 厚度
            glass: 玻璃材料（空字符串表示空气）
            semi_diameter: 半直径
            conic: 二次曲面系数
            comment: 注释
        """
        try:
            surface = self.lde.GetSurfaceAt(row)
            if radius is not None:
                surface.Radius = radius
            if thickness is not None:
                surface.Thickness = thickness
            if conic is not None:
                surface.Conic = conic
            if glass is not None:
                surface.Material = glass
            if semi_diameter is not None:
                surface.SemiDiameter = semi_diameter
            if comment is not None:
                surface.Comment = comment
            return True
        except Exception as e:
            raise Exception(f"设置表面失败: {e}")

    # 参数名 -> (LDECell 属性名, 该参数"变量化"时用的 solve 类型)
    # 依据 ZOS-API 实测可用 solve：
    #   Radius/Thickness/Conic 支持 Variable
    #   SemiDiameter 无 Variable，变量化对应 Automatic
    #   Material 无 Variable，变量化对应 MaterialSubstitute
    _PARAM_CELL = {
        "radius": ("RadiusCell", "Variable"),
        "thickness": ("ThicknessCell", "Variable"),
        "conic": ("ConicCell", "Variable"),
        "semi_diameter": ("SemiDiameterCell", "Automatic"),
        "glass": ("MaterialCell", "MaterialSubstitute"),
        "material": ("MaterialCell", "MaterialSubstitute"),
    }

    def _get_cell(self, row, parameter):
        entry = self._PARAM_CELL.get(parameter)
        if entry is None:
            raise Exception(f"未知参数: {parameter}")
        cell_name = entry[0]
        return getattr(self.lde.GetSurfaceAt(row), cell_name)

    def _set_solve(self, cell, solve_type):
        """把单元格设为指定 solve 类型（通用路径）"""
        if solve_type == "Fixed":
            cell.MakeSolveFixed()
            return
        enum_type = cell.GetType().GetProperty("Solve").PropertyType
        st = System.Enum.Parse(enum_type, solve_type)
        if not cell.IsSolveTypeSupported(st):
            raise Exception(f"该单元格不支持 solve 类型 {solve_type}")
        if solve_type == "Variable":
            cell.MakeSolveVariable()
            return
        data = cell.CreateSolveType(st)
        cell.SetSolveData(data)

    def set_variable(self, row, parameter, value=True):
        """把表面参数设为优化变量（或取消）

        按参数自动选用对应 solve：Radius/Thickness/Conic→Variable，
        SemiDiameter→Automatic，Glass→MaterialSubstitute；取消时一律回 Fixed。

        Args:
            row: 行号（ZOS 0 基：0=Object ... NumberOfRows-1）
            parameter: radius / thickness / conic / semi_diameter / glass
            value: True 变量化，False 取消

        Returns:
            是否成功
        """
        try:
            entry = self._PARAM_CELL.get(parameter)
            if entry is None:
                raise Exception(f"未知参数: {parameter}")
            target = entry[1] if value else "Fixed"
            self._set_solve(self._get_cell(row, parameter), target)
            return True
        except Exception as e:
            raise Exception(f"设置变量失败: {parameter}: {e}")

    def set_solve(self, row, parameter, solve_type):
        """把表面参数设为指定 solve 类型（完整控制）

        Args:
            row: 行号（从 1 开始）
            parameter: 参数名
            solve_type: solve 类型名，如 Variable / Fixed / Automatic /
                        MaterialSubstitute / MarginalRayHeight 等
        """
        try:
            self._set_solve(self._get_cell(row, parameter), solve_type)
            return True
        except Exception as e:
            raise Exception(f"设置 solve 失败: {parameter}: {e}")

    def get_variable(self, row, parameter):
        """查询表面参数当前 solve 类型名（Fixed 表示未变量化）"""
        return str(self._get_cell(row, parameter).Solve)

    def set_surface_variable(self, row, radius=False, thickness=False, glass=False, semi_diameter=False, conic=False):
        """设置表面多个参数为优化变量

        Args:
            row: 行号（ZOS 0 基：0=Object ... NumberOfRows-1）
            radius: 曲率半径是否变量
            thickness: 厚度是否变量
            glass: 玻璃是否变量
            semi_diameter: 半直径是否变量
            conic: 二次曲面系数是否变量
        """
        try:
            if radius:
                self.set_variable(row, "radius")
            if thickness:
                self.set_variable(row, "thickness")
            if conic:
                self.set_variable(row, "conic")
            if glass:
                self.set_variable(row, "glass")
            if semi_diameter:
                self.set_variable(row, "semi_diameter")
            return True
        except Exception as e:
            raise Exception(f"设置表面变量失败: {e}")

    def add_surface(self, row=1, surface_type="Standard", radius=0, thickness=0, glass="", conic=None, comment=None):
        """添加表面

        Args:
            row: 插入位置（ZOS 0 基：0=Object ... NumberOfRows-1）
            surface_type: 表面类型（如 Standard / EvenAspheric / CoordinateBreak）
            radius: 曲率半径
            thickness: 厚度
            glass: 玻璃材料（空字符串表示空气）
            conic: 二次曲面系数
            comment: 注释
        """
        try:
            surface = self.lde.InsertNewSurfaceAt(row)
            if surface_type and surface_type != "Standard":
                st_enum = surface.GetType().GetProperty("Type").PropertyType
                parsed = System.Enum.Parse(st_enum, surface_type)
                settings = surface.GetSurfaceTypeSettings(parsed)
                surface.ChangeType(settings)
            self.set_surface(row, radius=radius, thickness=thickness, glass=glass, conic=conic, comment=comment)
            return True
        except Exception as e:
            raise Exception(f"添加表面失败: {e}")

    def delete_surface(self, row):
        """删除表面

        Args:
            row: 行号（ZOS 0 基：0=Object ... NumberOfRows-1）
        """
        try:
            self.lde.RemoveSurfaceAt(row)
            return True
        except Exception as e:
            raise Exception(f"删除表面失败: {e}")

    def delete_all(self):
        """删除所有表面"""
        try:
            self.lde.DeleteAllRows()
            return True
        except Exception as e:
            raise Exception(f"删除所有表面失败: {e}")

    def get_first_order_data(self):
        """获取近轴数据（ZOS-API out 参数的原生位序）。

        ZOS `GetFirstOrderData(out EFL, out paraxialWorkingFNumber,
        out realWorkingFNumber, out paraxialImageHeight, out paraxialMagnification)`.
        旧版本曾把这些值误名为 focal_length / entrance_pupil_diameter /
        exit_pupil_diameter / f_number；那些键已删除，缺值应按位序明确失败，
        不能把 F/# 当成长度读取。
        """
        try:
            data = self.lde.GetFirstOrderData()
            return {
                "effective_focal_length": data[0],
                "paraxial_working_f_number": data[1],
                "real_working_f_number": data[2],
                "paraxial_image_height": data[3],
                "paraxial_magnification": data[4],
            }
        except Exception as e:
            raise Exception(f"获取近轴数据失败: {e}")

    def get_all_surfaces(self):
        """获取所有表面（ZOS 行号是 0 基：0=Object ... NumberOfRows-1）。

        旧版本从 1 遍历到 NumberOfRows，末行越界会在读取 Radius 时抛
        NullReferenceException；0 基与 `inspect lde` / daemon.get_lde_summary
        的 row 口径一致。
        """
        surfaces = []
        for i in range(0, self.number_of_rows):
            surfaces.append(self.get_surface_at(i))
        return surfaces
